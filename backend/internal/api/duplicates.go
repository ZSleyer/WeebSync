package api

import (
	"log/slog"
	"net/http"

	"github.com/ch4d1/weebsync/internal/auth"
)

// DuplicateTrashResponse says where the copy went: TrashPath is the handle
// POST /api/trash/restore takes to undo it.
type DuplicateTrashResponse struct {
	Status    string `json:"status" example:"ok"`
	TrashPath string `json:"trashPath"` // the copy's path inside its .weebsync-trash folder
}

// DuplicateTrashRequest is the body of handleDuplicateTrash.
type DuplicateTrashRequest struct {
	Path string `json:"path"` // local folder or file from a duplicate card
}

// handleDuplicateTrash moves one copy of a duplicate (a whole folder, or one
// file of a doubled episode) into the trash folder beside it, where the sweep
// deletes it after the grace period. Admin only: the library is shared.
//
//	@Summary		Trash a duplicate copy
//	@Description	Moves a local folder or file from the duplicates view into a .weebsync-trash folder next to it; the sweep deletes it after 14 days. Admin only.
//	@Tags			Suggestions
//	@Accept			json
//	@Produce		json
//	@Param			body	body		DuplicateTrashRequest	true	"Local path"
//	@Success		200		{object}	DuplicateTrashResponse
//	@Failure		400		{object}	ErrorResponse
//	@Failure		403		{object}	ErrorResponse
//	@Failure		404		{object}	ErrorResponse
//	@Failure		500		{object}	ErrorResponse
//	@Security		CookieAuth
//	@Router			/api/suggestions/duplicates/trash [post]
func (s *Server) handleDuplicateTrash(w http.ResponseWriter, r *http.Request) {
	u := auth.UserFrom(r.Context())
	var in DuplicateTrashRequest
	if !readJSON(w, r, &in) {
		return
	}
	abs, err := s.safeLocal(in.Path)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if s.isLocalRoot(abs) {
		writeErr(w, http.StatusBadRequest, "cannot trash a root")
		return
	}
	trashPath, err := s.trashPath(abs, trashWhy{Reason: "duplicate"})
	if err != nil {
		writeErr(w, http.StatusNotFound, "not moved: "+logSafe(err.Error()))
		return
	}
	// the index still lists the folder until the next library pass; without
	// this the rebuild below shows the duplicate again
	under, underArgs := subtreeCond("folder", in.Path)
	if _, err := s.DB.Exec(`DELETE FROM catalog_variants WHERE server_id = 0 AND `+under, underArgs...); err != nil {
		slog.Warn("duplicate trashed but still indexed", "err", err)
	}
	// every user's suggestions counted that copy
	s.staleSuggestions()
	s.rebuildSuggestions(u.ID)
	writeJSON(w, http.StatusOK, DuplicateTrashResponse{Status: "ok", TrashPath: trashPath})
}
