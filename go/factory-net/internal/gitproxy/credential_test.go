package gitproxy

import (
	"encoding/base64"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// #416: the forge gets the username its own HTTPS authentication expects, the proxy redacts the
// Basic credential it actually sent, and the username is fixed for the life of the session.
func TestProviderAwareCredential(t *testing.T) {
	var mu sync.Mutex
	var seen []string
	var reflected atomic.Value
	reflected.Store("")
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		user, pass, _ := req.BasicAuth()
		mu.Lock()
		seen = append(seen, user+":"+pass)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/x-git-upload-pack-advertisement")
		switch reflected.Load() {
		case "raw":
			// Force the credential across two reads in the buffered copier.
			io.WriteString(w, strings.Repeat("x", 32765)+user+":"+pass)
		case "base64":
			io.WriteString(w, base64.StdEncoding.EncodeToString([]byte(user+":"+pass)))
		default:
			io.WriteString(w, "0000")
		}
	}))
	defer up.Close()
	p := proxy(t, 0)
	last := func() string {
		t.Helper()
		mu.Lock()
		defer mu.Unlock()
		if len(seen) == 0 {
			t.Fatal("the forge saw no request")
		}
		return seen[len(seen)-1]
	}
	fetch := func(remote string) {
		t.Helper()
		if httpStatus(t, discovery(remote)) != 200 {
			t.Fatal("the session could not reach the forge")
		}
	}

	// A GitLab session authenticates as oauth2, not as GitHub's x-access-token.
	r := request(up.URL)
	r.Credential.Username = "oauth2"
	s := open(t, p, r)
	fetch(s.RemoteURL)
	if last() != "oauth2:"+token {
		t.Fatalf("upstream identity %q", last())
	}

	// A refresh renews the token under the same username.
	renewed := Credential{Token: "test-token-gitlab-renewed", ExpiresAt: time.Now().Add(time.Hour).UnixMilli(), Username: "oauth2"}
	if err := p.Update(s.ID, renewed); err != nil {
		t.Fatal(err)
	}
	fetch(s.RemoteURL)
	if last() != "oauth2:"+renewed.Token {
		t.Fatalf("refresh did not take effect: %q", last())
	}

	// A refresh may not rename the user: the forge a session authenticates to cannot change
	// under it, and the previous encoding would stop being redacted.
	renamed := renewed
	renamed.Token, renamed.Username = "test-token-gitlab-renamed", defaultGitUsername
	if err := p.Update(s.ID, renamed); err != ErrInvalid {
		t.Fatalf("renaming refresh: %v", err)
	}
	fetch(s.RemoteURL)
	if last() != "oauth2:"+renewed.Token {
		t.Fatalf("refused refresh changed the session: %q", last())
	}

	// Re-opening the same attempt under another username conflicts instead of switching silently.
	switched := r
	switched.Credential.Username = "root"
	if _, err := p.Open(switched); err != ErrConflict {
		t.Fatalf("reopen under another username: %v", err)
	}

	// A credential that names no username keeps GitHub's shape, which the factory's own local
	// git backend also expects.
	d := request(up.URL)
	d.Stage.ID, d.PushRefs = "default", []string{"refs/heads/factory/run-1/default"}
	fetch(open(t, p, d).RemoteURL)
	if last() != defaultGitUsername+":"+token {
		t.Fatalf("default upstream identity %q", last())
	}

	// Redaction follows what was sent: the pair as text and as the header's base64, which the
	// GitHub-shaped encoding would have missed.
	for _, mode := range []string{"raw", "base64"} {
		reflected.Store(mode)
		pair := "oauth2:" + renewed.Token
		encoded := base64.StdEncoding.EncodeToString([]byte(pair))
		res, err := http.Get(discovery(s.RemoteURL))
		if err != nil {
			continue
		}
		body, _ := io.ReadAll(res.Body)
		res.Body.Close()
		if strings.Contains(string(body), pair) || strings.Contains(string(body), encoded) {
			t.Fatalf("%s credential reflected to the sandbox", mode)
		}
	}
}

// A username rides in a header and is split from the password on the first colon, so the proxy
// refuses anything that could be reinterpreted there, at open and at refresh alike.
func TestInvalidCredentialUsername(t *testing.T) {
	p := proxy(t, 0)
	s := open(t, p, request("http://127.0.0.1"))
	for _, user := range []string{"oauth2:extra", "oauth2\rX", "oauth2\nX", "oauth2\x00", "oauth\x7f", "ünicode", strings.Repeat("u", 257)} {
		r := request("http://127.0.0.1")
		r.Stage.ID, r.PushRefs = "other", []string{"refs/heads/factory/run-1/other"}
		r.Credential.Username = user
		if _, err := p.Open(r); err != ErrInvalid {
			t.Fatalf("open with username %q: %v", user, err)
		}
		c := r.Credential
		if err := p.Update(s.ID, c); err != ErrInvalid {
			t.Fatalf("refresh with username %q: %v", user, err)
		}
	}
}

// An omitted username and an explicit "x-access-token" name the same effective forge user, so a
// reopen or a refresh that only switches between those two spellings must be accepted rather than
// refused as a renamed session (#416).
func TestDefaultUsernameRepresentation(t *testing.T) {
	for _, tc := range []struct{ open, again string }{{"", defaultGitUsername}, {defaultGitUsername, ""}} {
		p := proxy(t, 0)
		r := request("http://127.0.0.1")
		r.Credential.Username = tc.open
		s := open(t, p, r)

		// Reopen the same attempt under the other spelling: same effective user, not a conflict.
		reopen := r
		reopen.Credential.Username = tc.again
		if again, err := p.Open(reopen); err != nil || again.ID != s.ID {
			t.Fatalf("reopen %q->%q: %v", tc.open, tc.again, err)
		}

		// Refresh under the other spelling renews the token instead of being refused.
		renewed := Credential{Token: "test-token-renewed", ExpiresAt: time.Now().Add(time.Hour).UnixMilli(), Username: tc.again}
		if err := p.Update(s.ID, renewed); err != nil {
			t.Fatalf("refresh %q->%q: %v", tc.open, tc.again, err)
		}
	}
}
