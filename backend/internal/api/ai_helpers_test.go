package api

import (
	"database/sql"
	"testing"
)

// mustExec runs a statement a test depends on and fails the test when it
// does not go through.
func mustExec(t *testing.T, d *sql.DB, q string, args ...any) {
	t.Helper()
	if _, err := d.Exec(q, args...); err != nil {
		t.Fatal(err)
	}
}
