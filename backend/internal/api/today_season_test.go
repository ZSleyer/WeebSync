package api

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/ch4d1/weebsync/internal/anilist"
)

func TestSeasonsAt(t *testing.T) {
	series := func(format string, starts ...anilist.FuzzyDate) (out []anilist.Media) {
		for _, d := range starts {
			out = append(out, anilist.Media{Format: format, StartDate: d})
		}
		return out
	}
	seasons := map[string][]anilist.Media{
		"FALL 2026": series("TV", anilist.Date(2026, 9, 28), anilist.Date(2026, 10, 4), anilist.Date(2026, 10, 1)),
		// a preview days ahead and a film do not open the season
		"WINTER 2027": append(series("TV", anilist.Date(2027, 1, 6), anilist.Date(2026, 12, 27), anilist.Date(2026, 12, 31), 0),
			series("MOVIE", anilist.Date(2026, 12, 30))...),
		// one date of three says nothing yet
		"SPRING 2027": series("TV", anilist.Date(2027, 4, 9), anilist.Date(2027, 4, 0), 0),
		// opens after its quarter began
		"SUMMER 2027": series("ONA", anilist.Date(2027, 7, 3)),
	}
	list := func(season string, year int) []anilist.Media {
		return seasons[season+" "+time.Date(year, 1, 1, 0, 0, 0, 0, time.UTC).Format("2006")]
	}
	fall := todaySeason{"FALL", 2026, "2026-10-01", true}
	winter := todaySeason{"WINTER", 2027, "2026-12-31", true}
	spring := todaySeason{"SPRING", 2027, "2027-04-01", false}
	summer := todaySeason{"SUMMER", 2027, "2027-07-03", true}
	for _, tc := range []struct {
		day       string
		cur, next todaySeason
	}{
		{"2026-11-10", fall, winter},
		{"2026-12-30", fall, winter},
		{"2026-12-31", winter, spring}, // before the quarter turns
		{"2027-01-01", winter, spring},
		{"2027-04-01", spring, summer},
		{"2027-07-02", spring, summer}, // the quarter turned, the season not yet
		{"2027-07-03", summer, todaySeason{"FALL", 2027, "2027-10-01", false}},
	} {
		now, _ := time.ParseInLocation("2006-01-02 15:04", tc.day+" 23:30", time.FixedZone("", 3600))
		if got := seasonsAt(now, list); got.Current != tc.cur || got.Next != tc.next {
			t.Errorf("%s = %+v, want %+v then %+v", tc.day, got, tc.cur, tc.next)
		}
	}
}

// Without AniList the endpoint still answers, with the quarters.
func TestTodaySeasonEndpoint(t *testing.T) {
	mux, _, adminC, _, _, _ := setupUsersTest(t)
	if rec := doReq(mux, "GET", "/api/today/season", "", nil); rec.Code != 401 {
		t.Errorf("signed out = %d, want 401", rec.Code)
	}
	rec := doReq(mux, "GET", "/api/today/season", "", adminC)
	var got todaySeasonResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || rec.Code != 200 {
		t.Fatalf("%d %v %s", rec.Code, err, rec.Body)
	}
	if got.Current.Start == "" || got.Current.Exact || got.Next.Start <= got.Current.Start {
		t.Errorf("got %+v", got)
	}
}
