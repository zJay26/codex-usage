package server

import "time"

type hourWindow struct {
	Date       string      `json:"date"`
	Start      time.Time   `json:"start"`
	End        time.Time   `json:"end"`
	Hours      int         `json:"complete_hours"`
	Boundaries []time.Time `json:"boundaries,omitempty"`
}

func makeHourWindow(date string, loc *time.Location, now time.Time, complete bool) hourWindow {
	start, _ := time.ParseInLocation("2006-01-02", date, loc)
	end := start.AddDate(0, 0, 1)
	// Half-hour changes break the fixed 60-minute grid. Cut at the offset
	// change and at local clock hours on either side of it.
	if duration := end.Sub(start); duration == 23*time.Hour+30*time.Minute || duration == 24*time.Hour+30*time.Minute {
		window := hourWindow{Date: date, Start: start.UTC(), End: start.UTC(), Boundaries: []time.Time{start.UTC()}}
		for cursor := start; cursor.Before(end); {
			next := cursor.Add(time.Hour - time.Duration(cursor.Minute())*time.Minute - time.Duration(cursor.Second())*time.Second - time.Duration(cursor.Nanosecond()))
			_, transition := cursor.ZoneBounds()
			if transition.After(cursor) && transition.Before(next) {
				next = transition
			}
			if next.After(end) {
				next = end
			}
			if complete && next.After(now) {
				break
			}
			window.End = next.UTC()
			window.Boundaries = append(window.Boundaries, window.End)
			window.Hours++
			cursor = next
		}
		return window
	}
	if complete {
		now = now.In(loc)
		current := now.Add(-time.Duration(now.Minute())*time.Minute - time.Duration(now.Second())*time.Second - time.Duration(now.Nanosecond()))
		if current.Before(end) {
			end = current
		}
		if end.Before(start) {
			end = start
		}
	}
	return hourWindow{Date: date, Start: start.UTC(), End: end.UTC(), Hours: int(end.Sub(start) / time.Hour)}
}
