package api

import "fmt"

// Minimal catalog for server-delivered texts (email, web push) - these cannot
// be localized by the frontend, so the backend translates using the user's
// stored locale. API responses rendered by the frontend stay English and are
// localized there via i18next.
var catalog = map[string]map[string]string{
	"email.footer": {
		"en": "WeebSync · automatic notification",
		"de": "WeebSync · automatische Benachrichtigung",
	},
	"email.manage": {
		"en": "Manage notifications",
		"de": "Benachrichtigungen verwalten",
	},
	"email.verifyWelcome": {
		"en": "Welcome to WeebSync!",
		"de": "Willkommen bei WeebSync!",
	},
	"email.verifyIntro": {
		"en": "Please confirm your email address to activate your account:",
		"de": "Bitte bestätige deine E-Mail-Adresse, um dein Konto zu aktivieren:",
	},
	"email.verifyIgnore": {
		"en": "If you did not sign up, ignore this message.",
		"de": "Wenn du dich nicht registriert hast, ignoriere diese Nachricht.",
	},
	"email.verifyButton": {
		"en": "Confirm email",
		"de": "E-Mail bestätigen",
	},
	"email.verifySubject": {
		"en": "Confirm your email",
		"de": "E-Mail bestätigen",
	},
	"email.testSubject": {
		"en": "Test email",
		"de": "Test-E-Mail",
	},
	"email.testBody": {
		"en": "Mail from WeebSync reaches you: the email settings work.",
		"de": "Mail von WeebSync kommt bei dir an: die E-Mail-Einstellungen funktionieren.",
	},
	"email.resetSubject": {
		"en": "Set a new password",
		"de": "Neues Passwort setzen",
	},
	"email.resetIntro": {
		"en": "Someone asked to set a new password for your account. The link is good for an hour and once:",
		"de": "Jemand möchte für dein Konto ein neues Passwort setzen. Der Link gilt eine Stunde und einmal:",
	},
	"email.resetButton": {
		"en": "Set a new password",
		"de": "Neues Passwort setzen",
	},
	"email.resetIgnore": {
		"en": "If that was not you, ignore this message: your password stays as it is.",
		"de": "Warst du das nicht, ignoriere diese Nachricht: dein Passwort bleibt, wie es ist.",
	},
	"email.securityWhere": {
		"en": "When: %s · Address: %s · Browser: %s",
		"de": "Wann: %s · Adresse: %s · Browser: %s",
	},
	"login.title": {
		"en": "New sign-in to WeebSync",
		"de": "Neue Anmeldung bei WeebSync",
	},
	"login.body": {
		"en": "Someone just signed in to your account from a browser it has not used before.",
		"de": "Dein Konto wurde gerade in einem Browser angemeldet, den wir bei dir noch nicht kannten.",
	},
	"login.where": {
		"en": "When: %s · Browser: %s · Address: %s · Method: %s",
		"de": "Wann: %s · Browser: %s · Adresse: %s · Methode: %s",
	},
	"login.whereWithPlace": {
		"en": "When: %s · Browser: %s · Place: %s · Address: %s · Method: %s",
		"de": "Wann: %s · Browser: %s · Ort: %s · Adresse: %s · Methode: %s",
	},
	"login.notMe": {
		"en": "Was this you? Then there is nothing to do. If not, end the session under Settings → Account → Sessions and change your password.",
		"de": "Warst du das? Dann musst du nichts tun. Wenn nicht: beende die Sitzung unter Einstellungen → Konto → Sitzungen und ändere dein Passwort.",
	},
	"login.unknownBrowser": {
		"en": "unknown browser",
		"de": "unbekannter Browser",
	},
	"login.method.password": {
		"en": "password",
		"de": "Passwort",
	},
	"login.method.password2fa": {
		"en": "password and second factor",
		"de": "Passwort und zweiter Faktor",
	},
	"login.method.passkey": {
		"en": "passkey",
		"de": "Passkey",
	},
	"login.method.securityKey": {
		"en": "password and security key",
		"de": "Passwort und Sicherheitsschlüssel",
	},
	"login.method.sso": {
		"en": "SSO",
		"de": "SSO",
	},
	"email.securityNotMe": {
		"en": "Was this not you? Sign in to WeebSync, set a new password (or use \"Forgot password\" on the sign-in page) and end all other sessions under Settings → Account.",
		"de": "Warst du das nicht? Melde dich bei WeebSync an, setze ein neues Passwort (oder nutze „Passwort vergessen\" auf der Anmeldeseite) und beende alle anderen Sitzungen unter Einstellungen → Konto.",
	},
	"email.security.passwordChanged": {
		"en": "Your password was changed",
		"de": "Dein Passwort wurde geändert",
	},
	"email.security.passwordChanged.body": {
		"en": "The password of your account was changed. Your other sessions have been ended.",
		"de": "Das Passwort deines Kontos wurde geändert. Deine anderen Sitzungen wurden beendet.",
	},
	"email.security.passwordReset": {
		"en": "Your password was reset",
		"de": "Dein Passwort wurde zurückgesetzt",
	},
	"email.security.passwordReset.body": {
		"en": "A new password was set for your account through a reset link. All sessions have been ended.",
		"de": "Über einen Link aus der Passwort-vergessen-Mail wurde ein neues Passwort für dein Konto gesetzt. Alle Sitzungen wurden beendet.",
	},
	"email.security.passwordAdmin": {
		"en": "An administrator set your password",
		"de": "Ein Administrator hat dein Passwort gesetzt",
	},
	"email.security.passwordAdmin.body": {
		"en": "An administrator of this WeebSync set a new password for your account. All your sessions have been ended.",
		"de": "Ein Administrator dieser WeebSync-Instanz hat ein neues Passwort für dein Konto gesetzt. Alle deine Sitzungen wurden beendet.",
	},
	"email.security.totpOn": {
		"en": "Two-factor sign-in turned on",
		"de": "Zwei-Faktor-Anmeldung eingeschaltet",
	},
	"email.security.totpOn.body": {
		"en": "An authenticator app now has to confirm every password sign-in to your account.",
		"de": "Jede Anmeldung mit Passwort muss jetzt zusätzlich mit einem Code aus einer Authenticator-App bestätigt werden.",
	},
	"email.security.totpOff": {
		"en": "Two-factor sign-in turned off",
		"de": "Zwei-Faktor-Anmeldung ausgeschaltet",
	},
	"email.security.totpOff.body": {
		"en": "Your account no longer asks for a code from an authenticator app after the password.",
		"de": "Dein Konto fragt nach dem Passwort nicht mehr nach einem Code aus der Authenticator-App.",
	},
	"email.security.passkeyAdded": {
		"en": "A passkey was added",
		"de": "Ein Passkey wurde hinzugefügt",
	},
	"email.security.passkeyAdded.body": {
		"en": "A new passkey can now sign in to your account without a password.",
		"de": "Ein neuer Passkey kann sich jetzt ohne Passwort bei deinem Konto anmelden.",
	},
	"email.security.keyAdded": {
		"en": "A security key was added",
		"de": "Ein Sicherheitsschlüssel wurde hinzugefügt",
	},
	"email.security.keyAdded.body": {
		"en": "A new security key can now confirm password sign-ins to your account.",
		"de": "Ein neuer Sicherheitsschlüssel kann jetzt Anmeldungen mit Passwort bei deinem Konto bestätigen.",
	},
	"email.security.credentialRemoved": {
		"en": "A passkey or security key was removed",
		"de": "Ein Passkey oder Sicherheitsschlüssel wurde entfernt",
	},
	"email.security.credentialRemoved.body": {
		"en": "A passkey or security key was removed from your account and can no longer sign in.",
		"de": "Ein Passkey oder Sicherheitsschlüssel wurde von deinem Konto entfernt und kann sich nicht mehr anmelden.",
	},
	"email.pendingUserSubject": {
		"en": "An account waits for approval",
		"de": "Ein Konto wartet auf Freigabe",
	},
	"email.pendingUserBody": {
		"en": "%s signed up and waits for an admin to let them in: Settings → Users.",
		"de": "%s hat sich registriert und wartet darauf, dass ein Admin das Konto freischaltet: Einstellungen → Benutzer.",
	},
	"email.approvedSubject": {
		"en": "Your account is approved",
		"de": "Dein Konto ist freigeschaltet",
	},
	"email.approvedBody": {
		"en": "An admin let your account in. You can sign in now:",
		"de": "Ein Admin hat dein Konto freigeschaltet. Du kannst dich jetzt anmelden:",
	},
	"email.downloadDoneOne": {
		"en": "Download finished",
		"de": "Download fertig",
	},
	"email.downloadDoneMany": {
		"en": "%d downloads finished",
		"de": "%d Downloads fertig",
	},
	"email.downloadDoneIntroOne": {
		"en": "The following download has finished:",
		"de": "Der folgende Download ist fertig:",
	},
	"email.downloadDoneIntroMany": {
		"en": "The following downloads have finished:",
		"de": "Die folgenden Downloads sind fertig:",
	},
	"email.downloadFailedOne": {
		"en": "Download failed",
		"de": "Download fehlgeschlagen",
	},
	"email.downloadFailedMany": {
		"en": "%d downloads failed",
		"de": "%d Downloads fehlgeschlagen",
	},
	"email.downloadFailedIntroOne": {
		"en": "The following download has failed:",
		"de": "Der folgende Download ist fehlgeschlagen:",
	},
	"email.downloadFailedIntroMany": {
		"en": "The following downloads have failed:",
		"de": "Die folgenden Downloads sind fehlgeschlagen:",
	},
	"email.openDashboard": {
		"en": "Open dashboard",
		"de": "Dashboard öffnen",
	},
	"email.openPlex": {
		"en": "Open in %s ↗",
		"de": "In %s öffnen ↗",
	},
	"email.newUserSubject": {
		"en": "New registration",
		"de": "Neue Registrierung",
	},
	"email.newUserBody": {
		"en": "New account registered: %s",
		"de": "Neues Konto registriert: %s",
	},
	"push.itemDone": {
		"en": "%s downloaded",
		"de": "%s geladen",
	},
	"push.filesDone": {
		"en": "%d files downloaded",
		"de": "%d Dateien geladen",
	},
	"push.episodeNo": {
		"en": "Episode %s",
		"de": "Folge %s",
	},
	"push.episodesNo": {
		"en": "Episodes %s",
		"de": "Folgen %s",
	},
	"push.seasonNo": {
		"en": "Season %d",
		"de": "Staffel %d",
	},
	"push.actionPlay": {
		"en": "Play",
		"de": "Abspielen",
	},
	"push.actionRetry": {
		"en": "Retry",
		"de": "Erneut versuchen",
	},
	"push.downloadFailed": {
		"en": "Download failed",
		"de": "Download fehlgeschlagen",
	},
	"push.downloadDoneMany": {
		"en": "%d episodes downloaded",
		"de": "%d Folgen geladen",
	},
	"push.downloadFailedMany": {
		"en": "%d downloads failed",
		"de": "%d Downloads fehlgeschlagen",
	},
	"push.testTitle": {
		"en": "WeebSync test",
		"de": "WeebSync-Test",
	},
	"push.testBody": {
		"en": "Push notifications are working.",
		"de": "Push-Benachrichtigungen funktionieren.",
	},
	"notify.newSeries": {
		"en": "New series found",
		"de": "Neue Serie gefunden",
	},
	"notify.newSeriesMany": {
		"en": "%d new series found",
		"de": "%d neue Serien gefunden",
	},
	"notify.andMore": {
		"en": "and %d more",
		"de": "und %d weitere",
	},
	// A folder name on disk, not a label: the leading underscore keeps it out
	// of Plex's way, and it is only ever chosen when the folder is created.
	// Switching the interface language later does not rename what is there.
	// why.*: the one-line reason on a suggestion card, built where the
	// suggestion is; the frontend shows it as is
	"why.season":    {"en": "Season %d is on %s; you own season %s of this show.", "de": "Staffel %d liegt auf %s, lokal hast du Staffel %s."},
	"why.movie":     {"en": "The film is on %s; the series is in your library.", "de": "Der Film liegt auf %s, die Serie ist lokal vorhanden."},
	"why.episodes":  {"en": "%d of %d episodes are here; %s also has episode %s.", "de": "Lokal %d von %d Folgen, auf %s gibt es auch Folge %s."},
	"why.sequel":    {"en": "%s holds the earlier part of this show (%d of %d episodes); this continuation is not in the library.", "de": "%s hat den früheren Teil dieser Serie (%d von %d Folgen), diese Fortsetzung fehlt."},
	"why.upgrade":   {"en": "%s has %s.", "de": "%s bietet %s."},
	"why.res":       {"en": "%dp instead of %dp", "de": "%dp statt %dp"},
	"why.dub":       {"en": "dub %s", "de": "Dub %s"},
	"why.sub":       {"en": "subtitles %s", "de": "Untertitel %s"},
	"why.soft":      {"en": "selectable subtitles %s", "de": "wählbare Untertitel %s"},
	"why.loses":     {"en": "But it has %s, so the local copy is kept.", "de": "Dafür %s, die lokale Kopie bleibt."},
	"why.lossRes":   {"en": "only %dp instead of %dp", "de": "nur %dp statt %dp"},
	"why.lossDub":   {"en": "no dub %s", "de": "kein Dub %s"},
	"why.lossSub":   {"en": "no subtitles %s", "de": "keine Untertitel %s"},
	"why.dup":       {"en": "%d folders hold this %s; the marked one has the best quality.", "de": "%d Ordner enthalten diese %s, der markierte hat die beste Qualität."},
	"why.dupSeason": {"en": "season", "de": "Staffel"},
	"why.dupFilm":   {"en": "film", "de": "Film"},
	"why.dupep":     {"en": "Episode %s is in this folder more than once, as different files (the parts of a split episode count once).", "de": "Folge %s liegt mehrfach in diesem Ordner, als verschiedene Dateien (die Teile einer geteilten Folge zählen einmal)."},
	// One sentence per classified filesystem failure, for the mail and the push
	// that reach a reader who is not looking at the dashboard. What to change is
	// spelled out there; here it only has to stop being raw Go text.
	"fsError.permission_denied": {
		"en": "no write permission on the target directory",
		"de": "keine Schreibrechte auf dem Zielverzeichnis",
	},
	"fsError.disk_full": {
		"en": "no space left on the target drive",
		"de": "kein Speicherplatz mehr auf dem Ziellaufwerk",
	},
	"fsError.read_only": {
		"en": "the target directory is mounted read-only",
		"de": "das Zielverzeichnis ist schreibgeschützt eingehängt",
	},
	"fsError.auth_failed": {
		"en": "the server rejected the login, check the username and password in the server settings",
		"de": "der Server hat die Anmeldung abgelehnt, bitte Benutzername und Passwort in den Servereinstellungen prüfen",
	},
	"fsError.rename_failed": {
		"en": "downloaded in full, but the target refuses to be replaced (a network share, a merged mount, or a copy that belongs to someone else)",
		"de": "vollständig geladen, aber das Ziel lässt sich nicht ersetzen (Netzfreigabe, zusammengesetzter Mount oder eine Kopie, die jemand anderem gehört)",
	},
	// assistant answers for a recognised intent (see ai_intent.go)
	"ai.intent.error":           {"en": "I could not read that just now. Please try again.", "de": "Das konnte ich gerade nicht lesen. Versuch es bitte nochmal."},
	"ai.intent.noSyncs":         {"en": "You have no auto-syncs yet.", "de": "Du hast noch keine Auto-Syncs."},
	"ai.intent.syncsOne":        {"en": "You have 1 auto-sync: %s.", "de": "Du hast 1 Auto-Sync: %s."},
	"ai.intent.syncs":           {"en": "You have %d auto-syncs: %s.", "de": "Du hast %d Auto-Syncs: %s."},
	"ai.intent.more":            {"en": "+%d more", "de": "+%d weitere"},
	"ai.intent.season":          {"en": "season %d", "de": "Staffel %d"},
	"ai.intent.have":            {"en": "%s is in your library: %s.", "de": "%s hast du in deiner Bibliothek: %s."},
	"ai.intent.haveNone":        {"en": "%s is not in your library.", "de": "%s ist nicht in deiner Bibliothek."},
	"ai.intent.remoteNone":      {"en": "I found nothing on your servers for %s.", "de": "Auf deinen Servern habe ich nichts zu %s gefunden."},
	"ai.intent.proposed":        {"en": "A card for an auto-sync of %s is ready. Confirm it to set it up.", "de": "Die Karte für einen Auto-Sync von %s ist bereit. Bestätige sie, um ihn einzurichten."},
	"ai.intent.refused":         {"en": "I could not prepare that auto-sync.", "de": "Den Auto-Sync konnte ich nicht vorbereiten."},
	"ai.intent.refusedExists":   {"en": "You already have an auto-sync for that folder.", "de": "Für diesen Ordner hast du schon einen Auto-Sync."},
	"ai.intent.alreadySynced":   {"en": "You already auto-sync %s.", "de": "%s synchronisierst du schon automatisch."},
	"ai.intent.refusedGone":     {"en": "That folder is no longer on your server's index.", "de": "Der Ordner ist nicht mehr im Index deines Servers."},
	"ai.intent.refusedMismatch": {"en": "The folders I found belong to a different title.", "de": "Die gefundenen Ordner gehören zu einem anderen Titel."},
	"ai.intent.seasonNone":      {"en": "There is nothing new this season that you do not already have.", "de": "In dieser Saison gibt es nichts Neues, das du nicht schon hast."},
	"ai.intent.seasonNew":       {"en": "New this season: %s.", "de": "Neu in dieser Saison: %s."},
	"folder.unsorted": {
		"en": "_Unsorted",
		"de": "_Unzugeordnet",
	},
}

// tr resolves a catalog key for a locale, falling back to English; extra args
// go through fmt.Sprintf.
func tr(locale, key string, args ...any) string {
	m, ok := catalog[key]
	if !ok {
		return key
	}
	s, ok := m[locale]
	if !ok {
		s = m["en"]
	}
	if len(args) > 0 {
		return fmt.Sprintf(s, args...)
	}
	return s
}

// userLocale returns a user's stored locale, defaulting to English.
func (s *Server) userLocale(userID int64) string {
	var l string
	_ = s.DB.QueryRow(`SELECT locale FROM users WHERE id = ?`, userID).Scan(&l) // English on a failed read
	if l == "de" {
		return "de"
	}
	return "en"
}
