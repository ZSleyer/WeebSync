package api

import (
	"context"
	"log/slog"
	"net/http"
	"time"

	"github.com/ch4d1/weebsync/internal/anilist"
)

// The Today page says which broadcast season runs and when the next one
// begins. AniList names seasons by the quarter, but the first episodes come
// a day or two around its edge, so the dates are read off the series
// themselves.

// seasonLead is how far ahead of its quarter a season may open. An earlier
// start is a preview screening, not the season.
const seasonLead = 2 * 24 * time.Hour

// todaySeason is one broadcast season.
type todaySeason struct {
	Season string `json:"season" enums:"WINTER,SPRING,SUMMER,FALL"`
	Year   int    `json:"year"`
	// Start is the day of the first episodes (YYYY-MM-DD), or the first day
	// of the quarter while Exact is false
	Start string `json:"start"`
	// Exact is false while too few of the season's series have a date
	Exact bool `json:"exact"`
}

// todaySeasonResponse is the season on air and the one after it. The current
// one ends the day before the next begins.
type todaySeasonResponse struct {
	Current todaySeason `json:"current"`
	Next    todaySeason `json:"next"`
}

// seasonStart is the day the season of a quarter opens: its first series no
// earlier than seasonLead ahead. Until half of the series are dated the first
// known date says little, so the quarter's first day stands in, not exact.
func seasonStart(list []anilist.Media, quarter time.Time) (time.Time, bool) {
	var first time.Time
	series, dated := 0, 0
	for _, m := range list {
		if m.Format != "TV" && m.Format != "TV_SHORT" && m.Format != "ONA" {
			continue
		}
		series++
		d := fuzzyDay(m.StartDate)
		if d.IsZero() {
			continue
		}
		dated++
		if !d.Before(quarter.Add(-seasonLead)) && (first.IsZero() || d.Before(first)) {
			first = d
		}
	}
	if first.IsZero() || dated*2 < series {
		return quarter, false
	}
	return first, true
}

// seasonsAt finds the season on air on now's date and the one after it. list
// returns a season's series, or nothing when they are not to be had.
func seasonsAt(now time.Time, list func(season string, year int) []anilist.Media) todaySeasonResponse {
	today := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	type opening struct {
		at  time.Time
		out todaySeason
	}
	// the season n quarters from today's
	open := func(n int) opening {
		q := time.Date(today.Year(), (today.Month()-1)/3*3+1+time.Month(3*n), 1, 0, 0, 0, 0, time.UTC)
		season, year := animeSeason(q)
		at, exact := seasonStart(list(season, year), q)
		return opening{at, todaySeason{Season: season, Year: year, Start: at.Format(time.DateOnly), Exact: exact}}
	}
	cur := open(0)
	if today.Before(cur.at) {
		return todaySeasonResponse{Current: open(-1).out, Next: cur.out}
	}
	next := open(1)
	if !today.Before(next.at) {
		return todaySeasonResponse{Current: next.out, Next: open(2).out}
	}
	return todaySeasonResponse{Current: cur.out, Next: next.out}
}

// handleTodaySeason names the season on air and the next one.
//
//	@Summary		Current and next season
//	@Description	The anime season on air and the one after it, each with the day its first episodes come, read from AniList's popular series (cached). While too few series have a date, or AniList is unreachable, exact is false and start is the first day of the quarter.
//	@Tags			Downloads
//	@Produce		json
//	@Success		200	{object}	todaySeasonResponse
//	@Failure		401	{object}	ErrorResponse
//	@Security		CookieAuth
//	@Router			/api/today/season [get]
func (s *Server) handleTodaySeason(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	writeJSON(w, http.StatusOK, seasonsAt(time.Now(), func(season string, year int) []anilist.Media {
		if s.Anilist == nil {
			return nil
		}
		list, err := s.Anilist.Season(ctx, season, year)
		if err != nil {
			slog.Debug("today season", "season", season, "year", year, "err", err)
		}
		return list
	}))
}
