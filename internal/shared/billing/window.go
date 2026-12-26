package billing

import (
	"errors"
	"time"
)

var billingZone = time.FixedZone("UTC+8", 8*3600)
var ErrDates = errors.New("invalid entitlement dates")

// Window returns the natural monthly period containing at, before clipping to expiry.
func Window(opened, at time.Time) (start, reset time.Time, err error) {
	return WindowForDay(opened, at, nil)
}

// WindowForDay clips a custom monthly anchor to the last day of short months.
func WindowForDay(opened, at time.Time, day *int) (start, reset time.Time, err error) {
	if at.Before(opened) {
		return start, reset, ErrDates
	}
	opened = opened.In(billingZone)
	anchor := opened.Day()
	if day != nil {
		anchor = *day
	}
	y, m, _ := at.In(billingZone).Date()
	boundary := func(month time.Month) time.Time {
		last := time.Date(y, month+1, 0, 0, 0, 0, 0, billingZone)
		return time.Date(y, month, min(anchor, last.Day()), 0, 0, 0, 0, billingZone)
	}
	if at.Before(boundary(m)) {
		m--
	}
	start = boundary(m)
	if start.Before(opened) {
		start = opened
	}
	return start, boundary(m + 1), nil
}
