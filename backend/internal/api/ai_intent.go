package api

import (
	"context"
	"encoding/json"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/ch4d1/weebsync/internal/match"
)

// An intent is a classifier's verdict on the user's request, made before the
// chat reaches the server (on the device, or by a cheap model). When it is
// valid the server skips the model and runs the intent's fixed chain of the
// same tools the model would have called, emitting the same events, so the
// client renders it like any other answer. The intent is untrusted input: it
// only picks which read-only chain runs, and every tool still scopes to the
// signed-in user and every proposal still goes through aiPropose.

// aiIntent is what the classifier recognised.
type aiIntent struct {
	Kind  string `json:"kind" enums:"list_syncs,have,add_sync,season_new,other"`
	Title string `json:"title,omitempty"`
}

const (
	aiIntentTitleMax = 200 // runes
	aiIntentListMax  = 20  // names listed in an answer before "+N more"
	aiIntentPicks    = 3   // season_new recommends at most this many
	aiIntentTries    = 5   // add_sync offers at most this many folders to aiPropose
)

// intentTitleKey is the folded form of a title for the chains, "" when it is
// too short to tell works apart ("A", "Season 2", "!!!").
func intentTitleKey(t string) string {
	k := match.FoldKey(match.StripMarkers(t))
	if utf8.RuneCountInString(k) < 3 {
		return ""
	}
	return k
}

// intentTitleIs reports whether a catalog title is the requested title:
// equal once folded. Containment is not enough here, "Naruto" is inside
// "Boruto: Naruto Next Generations".
func intentTitleIs(matched, title string) bool {
	k := intentTitleKey(title)
	return k != "" && k == match.FoldKey(match.StripMarkers(matched))
}

// refusalKey maps one of aiPropose's model-directed reasons to a localized
// user text. The raw reason is never echoed.
func refusalKey(reason string) string {
	switch {
	case strings.Contains(reason, "already exists"):
		return "ai.intent.refusedExists"
	case strings.HasPrefix(reason, "unknown ref"), strings.HasPrefix(reason, "server not found"),
		strings.Contains(reason, "does not exist in the index"):
		return "ai.intent.refusedGone"
	case strings.Contains(reason, "is matched to"):
		return "ai.intent.refusedMismatch"
	}
	return "ai.intent.refused"
}

// UnmarshalJSON reads an intent leniently: untrusted input of the wrong
// shape (a string, a number, a kind that is no string) never fails the whole
// request, it just leaves the intent invalid, so the model loop takes over.
func (in *aiIntent) UnmarshalJSON(b []byte) error {
	var raw map[string]json.RawMessage
	if json.Unmarshal(b, &raw) != nil {
		*in = aiIntent{}
		return nil
	}
	var out aiIntent
	if json.Unmarshal(raw["kind"], &out.Kind) != nil {
		out.Kind = ""
	}
	if json.Unmarshal(raw["title"], &out.Title) != nil {
		out.Title = ""
	}
	*in = out
	return nil
}

// cleanTitle turns control, format (bidi marks, zero-width) and line or
// paragraph separator characters into spaces and collapses whitespace, so
// "Frieren\nSeason" stays two words.
func cleanTitle(t string) string {
	return strings.Join(strings.Fields(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) || unicode.Is(unicode.Zl, r) || unicode.Is(unicode.Zp, r) {
			return ' '
		}
		return r
	}, t)), " ")
}

// valid returns the intent normalised (characters cleaned, whitespace
// collapsed, length capped), or nil when the chain must not run: an unknown
// kind, "other", a missing title where the chain needs one, or a title with
// ';' in it (checked before the cut, so a ';' past the cap still counts). A
// nil result sends the request down the ordinary model loop.
func (in *aiIntent) valid() *aiIntent {
	if in == nil || strings.Contains(in.Title, ";") {
		return nil
	}
	title, _ := cutRunes(cleanTitle(in.Title), aiIntentTitleMax)
	title = strings.TrimSpace(title)
	switch in.Kind {
	case "list_syncs", "season_new":
	case "have":
		if title == "" {
			return nil
		}
	case "add_sync":
		// a title that folds to nothing would match every folder
		if intentTitleKey(title) == "" {
			return nil
		}
	default: // includes "other"
		return nil
	}
	return &aiIntent{Kind: in.Kind, Title: title}
}

// aiRunIntent runs the fixed chain of a valid intent and streams its events;
// the caller adds the final done. No model is involved: the answer is a
// short templated text in the user's language.
func (s *Server) aiRunIntent(ctx context.Context, userID int64, emit func(aiEvent), in *aiIntent) {
	loc := s.userLocale(userID)
	say := func(key string, args ...any) {
		emit(aiEvent{Type: "delta", Text: tr(loc, key, args...)})
	}
	call := func(name string, args map[string]any) (aiToolOut, []byte) {
		if args == nil {
			args = map[string]any{}
		}
		raw, err := json.Marshal(args)
		if err != nil { // plain strings and numbers: cannot happen
			raw = []byte("{}")
		}
		return s.aiEmitCall(emit, name, string(raw), func() aiToolOut { return s.aiTool(ctx, userID, name, string(raw)) })
	}
	// failed reports whether the tool answered with an error instead of data
	failed := func(b []byte) bool {
		var e struct {
			Error string `json:"error"`
		}
		return json.Unmarshal(b, &e) != nil || e.Error != ""
	}

	switch in.Kind {
	case "list_syncs":
		_, b := call("my_watches", nil)
		var res struct {
			Watches []struct {
				Title string `json:"title"`
			} `json:"watches"`
			Truncated bool `json:"truncated"`
			Total     int  `json:"total"`
		}
		if failed(b) || json.Unmarshal(b, &res) != nil {
			say("ai.intent.error")
			return
		}
		total := len(res.Watches)
		if res.Truncated && res.Total > total {
			total = res.Total
		}
		if total == 0 {
			say("ai.intent.noSyncs")
			return
		}
		names := make([]string, 0, aiIntentListMax)
		for i, w := range res.Watches {
			if i >= aiIntentListMax {
				break
			}
			names = append(names, w.Title)
		}
		list := strings.Join(names, ", ")
		if total > len(names) {
			list += " " + tr(loc, "ai.intent.more", total-len(names))
		}
		if total == 1 {
			say("ai.intent.syncsOne", list)
			return
		}
		say("ai.intent.syncs", total, list)

	case "have":
		_, b := call("library", map[string]any{"query": in.Title})
		var res struct {
			Folders []struct {
				Name       string `json:"name"`
				Season     int    `json:"season"`
				Resolution string `json:"resolution"`
			} `json:"folders"`
		}
		if failed(b) || json.Unmarshal(b, &res) != nil {
			say("ai.intent.error")
			return
		}
		if len(res.Folders) == 0 {
			say("ai.intent.haveNone", in.Title)
			return
		}
		parts := make([]string, 0, aiIntentListMax)
		for i, f := range res.Folders {
			if i >= aiIntentListMax {
				break
			}
			var detail []string
			if f.Season > 0 {
				detail = append(detail, tr(loc, "ai.intent.season", f.Season))
			}
			if f.Resolution != "" {
				detail = append(detail, f.Resolution)
			}
			p := f.Name
			if len(detail) > 0 {
				p += " (" + strings.Join(detail, ", ") + ")"
			}
			parts = append(parts, p)
		}
		list := strings.Join(parts, "; ")
		if len(res.Folders) > len(parts) {
			list += " " + tr(loc, "ai.intent.more", len(res.Folders)-len(parts))
		}
		say("ai.intent.have", in.Title, list)

	case "add_sync":
		_, b := call("search_remote", map[string]any{"query": in.Title})
		var res struct {
			Folders []struct {
				Ref       string `json:"ref"`
				MatchedTo string `json:"matchedTo"`
			} `json:"folders"`
		}
		if failed(b) || json.Unmarshal(b, &res) != nil {
			say("ai.intent.error")
			return
		}
		// folders the catalog matched to this very title come first, then
		// unmatched ones, then folders matched to some other title
		type try struct {
			ref   string
			agree bool
		}
		var agree, unmatched, other []try
		for _, f := range res.Folders {
			switch {
			case f.Ref == "":
			case f.MatchedTo != "" && intentTitleIs(f.MatchedTo, in.Title):
				agree = append(agree, try{f.Ref, true})
			case f.MatchedTo == "":
				unmatched = append(unmatched, try{f.Ref, false})
			default:
				other = append(other, try{f.Ref, false})
			}
		}
		tries := append(append(agree, unmatched...), other...)
		if len(tries) == 0 {
			say("ai.intent.remoteNone", in.Title)
			return
		}
		if len(tries) > aiIntentTries {
			tries = tries[:aiIntentTries]
		}
		// the first hit aiPropose accepts wins; when none does, the first
		// refusal is what the user hears
		firstReason := ""
		for _, t := range tries {
			out, pb := call("propose", map[string]any{"kind": "watch", "ref": t.ref, "title": in.Title})
			if out.proposal != nil {
				say("ai.intent.proposed", in.Title)
				return
			}
			var r struct {
				Reason string `json:"reason"`
			}
			if json.Unmarshal(pb, &r) != nil {
				r.Reason = ""
			}
			// the title's own folder already has an auto-sync: another
			// folder must not be offered under this title
			if t.agree && refusalKey(r.Reason) == "ai.intent.refusedExists" {
				say("ai.intent.alreadySynced", in.Title)
				return
			}
			if firstReason == "" {
				firstReason = r.Reason
			}
		}
		say(refusalKey(firstReason))

	case "season_new":
		season, year := animeSeason(time.Now())
		_, b := call("seasonal", map[string]any{"season": season, "year": year})
		var res struct {
			Anime []struct {
				ID         int  `json:"id"`
				Score      int  `json:"averageScore"`
				Owned      bool `json:"owned"`
				InAutoSync bool `json:"inAutoSync"`
			} `json:"anime"`
		}
		if failed(b) || json.Unmarshal(b, &res) != nil {
			say("ai.intent.error")
			return
		}
		type pick struct {
			ID    int    `json:"id"`
			Score int    `json:"-"`
			Src   string `json:"source"`
		}
		var picks []pick
		for _, a := range res.Anime {
			if !a.Owned && !a.InAutoSync {
				picks = append(picks, pick{ID: a.ID, Score: a.Score, Src: "anilist"})
			}
		}
		sort.SliceStable(picks, func(i, j int) bool { return picks[i].Score > picks[j].Score })
		if len(picks) > aiIntentPicks {
			picks = picks[:aiIntentPicks]
		}
		if len(picks) == 0 {
			say("ai.intent.seasonNone")
			return
		}
		out, _ := call("recommend", map[string]any{"titles": picks})
		var names []string
		for _, c := range out.cards {
			names = append(names, aiTitle(c.Media))
		}
		if len(names) == 0 {
			say("ai.intent.seasonNone")
			return
		}
		say("ai.intent.seasonNew", strings.Join(names, ", "))
	}
}
