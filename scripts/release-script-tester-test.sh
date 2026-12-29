#!/bin/sh
# release-script-tester-test.sh — drives the real scripts/release-script-tester.sh
# against a throwaway git repo (with a local bare "origin") and stub `gh` and
# `npm` executables first on PATH. Git is the real git, behind a logging shim.
#
# Usage:
#   scripts/release-script-tester-test.sh
#
# Nothing here touches the network, GitHub or npm. Each scenario runs in its own
# temp dir; every stub logs its argv to $T/calls.log, and the assertions read
# that log.

set -eu

HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/release-script-tester.sh"
REAL_GIT="$(command -v git)"
export REAL_GIT
PASSED=0
FAILED=0
TMP_ROOT="$(mktemp -d)"
trap 'rm -rf "$TMP_ROOT"' EXIT

NAME=@agiledigital/pingone-aic-script-tester

# new_scenario <name>: build $T with a repo, a bare origin and the stubs.
new_scenario() {
  T="$TMP_ROOT/$1"
  mkdir -p "$T/bin" "$T/state"
  : >"$T/calls.log"
  export CALLS="$T/calls.log" STATE="$T/state"

  cat >"$T/bin/git" <<'STUB'
#!/bin/sh
echo "git $*" >>"$CALLS"
# Simulate an SSH agent with no keys: the push to `origin` fails for
# authentication, a push to the HTTPS URL works (insteadOf maps it to the bare repo).
if [ -n "${FAKE_PUSH_AUTH_FAIL:-}" ]; then
  case "$*" in
    "push origin "*)
      echo "git@github.com: Permission denied (publickey)." >&2
      exit 128
      ;;
  esac
fi
exec "$REAL_GIT" "$@"
STUB

  cat >"$T/bin/gh" <<'STUB'
#!/bin/sh
echo "gh $*" >>"$CALLS"
case "$1 $2" in
  "auth status") exit 0 ;;
  "run list")
    case "$*" in
      *ci.yml*) echo "${FAKE_CI:-completed success}" ;;
      *release-script-tester.yml*) echo 4242 ;;
    esac
    ;;
  "run watch") exit "${FAKE_WATCH_RC:-0}" ;;
  "run view") echo "FAKE FAILING LOG LINE" ;;
esac
exit 0
STUB

  cat >"$T/bin/npm" <<'STUB'
#!/bin/sh
echo "npm $*" >>"$CALLS"
case "$1" in
  view)
    case "$2" in
      @agiledigital/pingone-aic-script-tester@*)
        v="${2##*@}"
        if grep -qx "$v" "$STATE/published" 2>/dev/null; then echo "$v"; exit 0; fi
        echo "npm error code E404" >&2
        exit 1
        ;;
      *)
        [ "$3" = "dist-tags.emulator" ] && [ -f "$STATE/tagged" ] && cat "$STATE/tagged"
        exit 0
        ;;
    esac
    ;;
  whoami)
    [ -f "$STATE/signedout" ] && { echo "npm error code ENEEDAUTH" >&2; exit 1; }
    echo dave
    ;;
  login) rm -f "$STATE/signedout" ;;
  stage)
    case "$2" in
      list)
        # Real npm (11.19) refuses a version spec here, with EUSAGE.
        case "$3" in *@*@* | [!@]*@*)
          echo "npm error code EUSAGE" >&2
          echo "npm error Version specifiers are not supported for listing staged packages" >&2
          exit 1 ;;
        esac
        row() { printf '{"id":"%s","packageName":"%s","version":"%s","tag":"emulator","status":"validating"}' "$1" "$FAKE_NAME" "$FAKE_VERSION"; }
        other='{"id":"stg-old","packageName":"'"$FAKE_NAME"'","version":"0.0.1-emulator.1","status":"validating"}'
        case "${FAKE_STAGE_COUNT:-1}" in
          0) echo "[$other]" ;;
          1) echo "[$other,$(row stg-001)]" ;;
          *) echo "[$(row stg-001),$(row stg-002)]" ;;
        esac
        ;;
      view)
        case "$*" in
          *--json*)
            # Validating for FAKE_VALIDATING_VIEWS views, then ready.
            n="$(cat "$STATE/views" 2>/dev/null || echo 0)"
            echo $((n + 1)) >"$STATE/views"
            if [ "$n" -lt "${FAKE_VALIDATING_VIEWS:-0}" ]; then st=validating; else st=ready; fi
            printf '{"id":"%s","packageName":"%s","version":"%s","status":"%s"}\n' "$3" "$FAKE_NAME" "$FAKE_VERSION" "$st"
            ;;
          *) echo "staged: $3" ;;
        esac
        ;;
      approve)
        [ -z "${FAKE_APPROVE_FAIL_NO_OTP:-}" ] || case "$*" in *--otp*) ;; *) exit 1 ;; esac
        echo "$FAKE_VERSION" >>"$STATE/published"
        echo "$FAKE_VERSION" >"$STATE/tagged"
        ;;
    esac
    ;;
esac
exit 0
STUB
  chmod +x "$T/bin/git" "$T/bin/gh" "$T/bin/npm"

  # A bare origin, addressed by the URLs the real remote would have.
  "$REAL_GIT" init -q --bare -b main "$T/origin.git"
  "$REAL_GIT" init -q -b main "$T/repo"
  (
    cd "$T/repo"
    git config user.email test@example.invalid
    git config user.name Test
    git config commit.gpgsign false
    git config tag.gpgsign false
    git config remote.origin.url git@github.com:test/repo.git
    git config "url.$T/origin.git.insteadOf" git@github.com:test/repo.git
    git config --add "url.$T/origin.git.insteadOf" https://github.com/test/repo.git
    mkdir -p scripts packages/rhino-local
    cp "$SCRIPT" scripts/release-script-tester.sh
    printf '{\n  "name": "%s",\n  "version": "0.4.0-emulator.4"\n}\n' "$NAME" >packages/rhino-local/package.json
    cat >package-lock.json <<'JSON'
{
  "name": "root",
  "lockfileVersion": 3,
  "packages": {
    "": { "name": "root" },
    "node_modules/@agiledigital/pingone-aic-script-tester": { "resolved": "packages/rhino-local", "link": true },
    "packages/rhino-local": {
      "name": "@agiledigital/pingone-aic-script-tester",
      "version": "0.4.0-emulator.4"
    }
  }
}
JSON
    git add -A
    git commit -q -m initial
    git push -q origin main
    echo scratch >untracked.txt
  )
  : >"$T/calls.log"
  echo 0.4.0-emulator.4 >"$STATE/published"
  unset FAKE_CI FAKE_WATCH_RC FAKE_STAGE_COUNT FAKE_APPROVE_FAIL_NO_OTP FAKE_PUSH_AUTH_FAIL FAKE_VALIDATING_VIEWS
  FAKE_NAME=$NAME FAKE_VERSION=0.4.0-emulator.5
  export FAKE_NAME FAKE_VERSION
}

# release <stdin-text> [args...]: run the script in the scenario; sets RC, OUT.
release() {
  input="$1"
  shift
  RC=0
  OUT="$(cd "$T/repo" && printf '%s' "$input" |
    PATH="$T/bin:$PATH" RELEASE_POLL_SECS=0 RELEASE_STAGE_POLL_SECS=0 RELEASE_POLL_TRIES=2 \
      sh scripts/release-script-tester.sh "$@" 2>&1)" || RC=$?
}

ok() { PASSED=$((PASSED + 1)); }
bad() {
  FAILED=$((FAILED + 1))
  echo "FAIL [$CASE]: $*" >&2
  echo "--- output ---" >&2
  echo "$OUT" >&2
  echo "--- calls ---" >&2
  cat "$CALLS" >&2
}
expect_rc() { if [ "$RC" -eq "$1" ]; then ok; else bad "exit $RC, wanted $1"; fi; }
expect_out() { if printf '%s' "$OUT" | grep -qF -- "$1"; then ok; else bad "output lacks: $1"; fi; }
expect_called() { if grep -qE -- "$1" "$CALLS"; then ok; else bad "never called: $1"; fi; }
expect_not_called() { if grep -qE -- "$1" "$CALLS"; then bad "unexpectedly called: $1"; else ok; fi; }
expect_pkg_version() {
  v="$(cd "$T/repo" && node -p "require('./packages/rhino-local/package.json').version")"
  if [ "$v" = "$1" ]; then ok; else bad "package.json version $v, wanted $1"; fi
}
# expect_order <regex>...: each pattern's first match comes after the previous.
expect_order() {
  last=0
  for pat in "$@"; do
    n="$(grep -nE -- "$pat" "$CALLS" | head -n1 | cut -d: -f1)"
    if [ -z "$n" ]; then bad "never called: $pat"; return; fi
    if [ "$n" -le "$last" ]; then bad "out of order: $pat"; return; fi
    last="$n"
  done
  ok
}

NOT_MUTATING='^(git (commit|push|tag -a|add)|npm (login|stage approve)|gh run watch)'

CASE="fresh run"
new_scenario fresh
release "y
"
expect_rc 0
expect_pkg_version 0.4.0-emulator.5
expect_order 'git commit -m chore\(script-tester\): release 0.4.0-emulator.5' \
  'git push origin main' 'git tag -a script-tester-v0.4.0-emulator.5' \
  'git push origin refs/tags/script-tester-v0.4.0-emulator.5' \
  'gh run watch 4242 --exit-status' 'npm whoami' "npm stage list $NAME --json" \
  'npm stage view stg-001' 'npm stage approve stg-001' \
  'npm view @agiledigital/pingone-aic-script-tester dist-tags.emulator'
expect_out "npm install $NAME@emulator"
expect_not_called 'npm login'
expect_not_called 'push .*(--force|--tags)'
# The bump touched the lockfile's workspace entry and nothing else of it.
lock="$(cd "$T/repo" && node -p "require('./package-lock.json').packages['packages/rhino-local'].version")"
if [ "$lock" = 0.4.0-emulator.5 ]; then ok; else bad "lockfile version $lock"; fi
if [ "$("$REAL_GIT" -C "$T/repo" ls-remote origin refs/tags/script-tester-v0.4.0-emulator.5 | wc -l)" -eq 1 ]; then ok; else bad "tag not on origin"; fi
if [ "$("$REAL_GIT" -C "$T/repo" status --porcelain --untracked-files=no | wc -l)" -eq 0 ]; then ok; else bad "tree left dirty"; fi

CASE="rerun after the tag exists (staged, not yet approved)"
new_scenario rerun
release "y
"
: >"$CALLS"
rm -f "$STATE/tagged"
# Back to "staged but not published": npm has not seen the version yet.
printf '0.4.0-emulator.4\n' >"$STATE/published"
release "y
"
expect_rc 0
expect_out "resuming release 0.4.0-emulator.5"
expect_out "tag script-tester-v0.4.0-emulator.5 is already on origin at"
expect_not_called 'git (commit|tag -a)'
expect_not_called 'git push'
expect_pkg_version 0.4.0-emulator.5
expect_called 'npm stage approve stg-001'

CASE="rerun after publishing only confirms, until something lands on main"
new_scenario republish
release "y
"
: >"$CALLS"
release "y
"
expect_rc 0
expect_out "0.4.0-emulator.5 is already published and main has nothing newer"
expect_out "published $NAME@0.4.0-emulator.5 under dist-tag emulator"
expect_not_called "$NOT_MUTATING"
expect_not_called 'git tag'
expect_pkg_version 0.4.0-emulator.5
(cd "$T/repo" && echo fix >later.txt && git add later.txt && git commit -q -m "fix: later" && git push -q origin main)
release "n
"
expect_pkg_version 0.4.0-emulator.6

CASE="explicit version finishes a tagged release after later commits on main"
new_scenario later
release "n
"
(cd "$T/repo" && echo fix >later.txt && git add later.txt && git commit -q -m "fix: later" && git push -q origin main)
tagged_commit="$("$REAL_GIT" -C "$T/repo" rev-parse HEAD~1)"
: >"$CALLS"
release "y
" 0.4.0-emulator.5
expect_rc 0
expect_out "already on origin at $(echo "$tagged_commit" | cut -c1-8), its release commit"
expect_called "gh run list --workflow release-script-tester.yml --event push --commit $tagged_commit"
expect_not_called 'git (commit|tag -a|push)'
expect_called 'npm stage approve stg-001'
CASE="a tag on some other commit still stops"
new_scenario othertag
(cd "$T/repo" && git tag -a script-tester-v0.4.0-emulator.5 -m x && git push -q origin refs/tags/script-tester-v0.4.0-emulator.5 && echo y >other.txt && git add other.txt && git commit -q -m "other" && git push -q origin main)
: >"$CALLS"
release "y
" 0.4.0-emulator.5
expect_rc 1
expect_out "resolve by hand"
expect_not_called 'npm stage approve'

CASE="resume after a bump commit that was never pushed"
new_scenario resume
(
  cd "$T/repo"
  node -e '
    const fs=require("fs");const p="packages/rhino-local/package.json";
    const j=JSON.parse(fs.readFileSync(p));j.version="0.4.0-emulator.5";
    fs.writeFileSync(p,JSON.stringify(j,null,2)+"\n")'
  git commit -q -am "chore(script-tester): release 0.4.0-emulator.5"
)
release "y
"
expect_rc 0
expect_out "resuming release 0.4.0-emulator.5"
expect_not_called 'git commit'
expect_called 'git push origin main'
expect_called 'git tag -a'

CASE="version already on npm"
new_scenario published
echo 0.4.0-emulator.5 >>"$STATE/published"
echo 0.4.0-emulator.5 >"$STATE/tagged"
release "" 0.4.0-emulator.5
expect_rc 0
expect_out "npm already has $NAME@0.4.0-emulator.5"
expect_not_called "$NOT_MUTATING"
expect_called 'npm view @agiledigital/pingone-aic-script-tester@0.4.0-emulator.5 version'

CASE="red CI stops before the tag"
new_scenario redci

FAKE_CI="completed failure"
export FAKE_CI
release ""
expect_rc 1
expect_out "not green"
expect_not_called 'git (commit|tag -a|push)'
expect_pkg_version 0.4.0-emulator.4
unset FAKE_CI

CASE="unfinished CI stops too"
new_scenario pendingci
FAKE_CI="in_progress " && export FAKE_CI
release ""
expect_rc 1
expect_out "has not finished"
expect_not_called 'git (commit|tag -a|push)'
unset FAKE_CI

CASE="signed out runs npm login"
new_scenario signedout
touch "$STATE/signedout"
release "y
"
expect_rc 0
expect_order 'npm whoami' 'npm login' 'npm stage list'
if [ "$(grep -c '^npm whoami' "$CALLS")" -eq 2 ]; then ok; else bad "whoami not rechecked after login"; fi

CASE="failed release run prints the log tail and stops before npm"
new_scenario watchfail
FAKE_WATCH_RC=1 && export FAKE_WATCH_RC
release "y
"
expect_rc 1
expect_out "FAKE FAILING LOG LINE"
expect_called 'gh run view 4242 --log-failed'
expect_not_called 'npm (whoami|login|stage)'
unset FAKE_WATCH_RC

CASE="no staged version stops"
new_scenario nostage
FAKE_STAGE_COUNT=0 && export FAKE_STAGE_COUNT
release "y
"
expect_rc 1
expect_out "no staged"
expect_not_called 'npm stage approve'
CASE="two staged versions stop"
new_scenario twostage
FAKE_STAGE_COUNT=2 && export FAKE_STAGE_COUNT
release "y
"
expect_rc 1
expect_out "2 staged entries"
expect_not_called 'npm stage approve'
unset FAKE_STAGE_COUNT

CASE="waits while npm validates the staged version, then approves"
new_scenario validating
FAKE_VALIDATING_VIEWS=1 && export FAKE_VALIDATING_VIEWS
release "y
"
expect_rc 0
expect_out "still validating"
expect_out "status: ready"
if [ "$(grep -c '^npm stage view stg-001 --json' "$CALLS")" -eq 2 ]; then ok; else bad "status not polled twice"; fi
expect_order 'npm stage view stg-001 --json' 'npm stage approve stg-001'
CASE="gives up while still validating, without approving"
new_scenario stillvalidating
FAKE_VALIDATING_VIEWS=5 && export FAKE_VALIDATING_VIEWS
release "y
"
expect_rc 1
expect_out "still validating; rerun later"
expect_not_called 'npm stage approve'
unset FAKE_VALIDATING_VIEWS

CASE="declining the prompt does not approve"
new_scenario decline
release "n
"
expect_rc 1
expect_out "not approved"
expect_not_called 'npm stage approve'

CASE="OTP retry when npm cannot prompt"
new_scenario otp
FAKE_APPROVE_FAIL_NO_OTP=1 && export FAKE_APPROVE_FAIL_NO_OTP
release "y
123456
"
expect_rc 0
expect_called 'npm stage approve stg-001 --otp 123456'
if printf '%s' "$OUT" | grep -q 123456; then bad "OTP was echoed"; else ok; fi
unset FAKE_APPROVE_FAIL_NO_OTP

CASE="push retries over HTTPS after an authentication failure"
new_scenario authretry
FAKE_PUSH_AUTH_FAIL=1 && export FAKE_PUSH_AUTH_FAIL
release "y
"
expect_rc 0
expect_called 'git push origin main'
expect_called 'credential.helper=!gh auth git-credential push https://github.com/test/repo.git main'
expect_called 'push https://github.com/test/repo.git refs/tags/script-tester-v0.4.0-emulator.5'
unset FAKE_PUSH_AUTH_FAIL

CASE="dry run changes nothing"
new_scenario dry
release "" --dry-run
expect_rc 0
expect_out "would run: git commit"
expect_out "would run: gh run watch <run-id> --exit-status"
expect_not_called "$NOT_MUTATING"
expect_not_called 'git tag'
expect_pkg_version 0.4.0-emulator.4
if [ "$("$REAL_GIT" -C "$T/repo" rev-parse HEAD)" = "$("$REAL_GIT" -C "$T/origin.git" rev-parse main)" ]; then ok; else bad "dry run moved a ref"; fi

CASE="refuses a dirty tracked tree, off-main, non-prerelease"
new_scenario guards
echo x >>"$T/repo/package-lock.json"
release ""
expect_rc 1
expect_out "uncommitted changes"
"$REAL_GIT" -C "$T/repo" checkout -q -- package-lock.json
"$REAL_GIT" -C "$T/repo" checkout -q -b topic
release ""
expect_rc 1
expect_out "release from main"
"$REAL_GIT" -C "$T/repo" checkout -q main
(cd "$T/repo" && node -e '
  const fs=require("fs");const p="packages/rhino-local/package.json";
  const j=JSON.parse(fs.readFileSync(p));j.version="0.5.0";
  fs.writeFileSync(p,JSON.stringify(j,null,2)+"\n")' && git commit -q -am "plain" && git push -q origin main)
release ""
expect_rc 1
expect_out "not a prerelease"

echo "release-script-tester-test: $PASSED passed, $FAILED failed"
[ "$FAILED" -eq 0 ]
