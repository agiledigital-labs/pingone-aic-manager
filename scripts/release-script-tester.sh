#!/bin/sh
# release-script-tester.sh — publish a prerelease of
# @agiledigital/pingone-aic-script-tester (packages/rhino-local) to npm.
#
# Usage:
#   scripts/release-script-tester.sh [--dry-run] [--stage-id <id>] [<version>]
#
# With no <version> it bumps the prerelease counter: 0.4.0-emulator.4 becomes
# 0.4.0-emulator.5. A current version that is not a prerelease needs an explicit
# <version>.
#
# What it does, in order. Every step checks whether it is already done, so a
# rerun after any failure carries on where the last run stopped:
#   1  preflight   main, clean tracked files, level with origin/main, gh signed
#                  in, green CI on main, version not already on npm
#   2  bump        packages/rhino-local/package.json (+ package-lock.json),
#                  commit "chore(script-tester): release <version>"
#   3  push main
#   4  tag         script-tester-v<version>, pushed
#   5  wait        for the release workflow run (.github/workflows/
#                  release-script-tester.yml), which stages the version at npm
#   6  npm login   if `npm whoami` fails
#   7  approve     `npm stage list`, `npm stage view`, ask, `npm stage approve`
#   8  confirm     the version and its dist-tag are visible on the registry
#
# --dry-run runs the read-only preflight, then prints every command it would run
# and changes nothing.
#
# Resuming: with no <version>, a HEAD that is this script's own release commit
# is taken as the release in progress, so a rerun never bumps again: it carries
# on, or, once npm has the version, only confirms it. A later commit on main
# makes a run with no argument start the next version. To finish or re-check a
# specific version, or to release again with nothing new, pass the version.
#
# --stage-id skips the `npm stage list` lookup, for when more than one staged
# entry matches.
#
# Environment: RELEASE_POLL_SECS (default 5) and RELEASE_POLL_TRIES (default 24
# for the workflow run, 12 for the registry, 120 for npm's validation of the
# staged version, polled every RELEASE_STAGE_POLL_SECS, default 15) set the
# waits; the tests shrink them.
#
# This script pushes to origin: main and the one tag, never --force, never
# --tags. If a push fails for authentication it retries once over HTTPS with
# `gh auth git-credential`.

set -eu

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "$HERE")"
cd "$ROOT"

PKG_DIR=packages/rhino-local
PKG_JSON=$PKG_DIR/package.json
LOCK=package-lock.json
TAG_PREFIX=script-tester-v
WORKFLOW=release-script-tester.yml
POLL_SECS="${RELEASE_POLL_SECS:-5}"
POLL_TRIES="${RELEASE_POLL_TRIES:-}"

USAGE="usage: scripts/release-script-tester.sh [--dry-run] [--stage-id <id>] [<version>]"

die() {
  echo "release-script-tester: $*" >&2
  exit 1
}

say() {
  echo "==> $*"
}

DRY_RUN=0
VERSION=""
STAGE_ID=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --stage-id)
      [ $# -ge 2 ] || die "--stage-id needs a value
$USAGE"
      STAGE_ID="$2"
      shift
      ;;
    -h | --help)
      echo "$USAGE"
      exit 0
      ;;
    -*) die "unknown flag '$1'
$USAGE" ;;
    *)
      [ -z "$VERSION" ] || die "unexpected argument '$1'
$USAGE"
      VERSION="$1"
      ;;
  esac
  shift
done

# Mutating commands go through here, so --dry-run has one place to stop them.
run() {
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "would run: $*"
  else
    "$@"
  fi
}

pkg_field() {
  node -p "require('./$PKG_JSON').$1"
}

NAME="$(pkg_field name)"
CURRENT="$(pkg_field version)"

# ---- remote access --------------------------------------------------------
# Network git commands try origin as configured. If that fails for
# authentication (the SSH agent sometimes holds no keys), they retry once over
# HTTPS with gh as the credential helper. Anything else fails at once.

is_auth_failure() {
  printf '%s' "$1" | grep -Eqi \
    'permission denied|publickey|authentication failed|could not read from remote|could not read username|terminal prompts disabled'
}

https_url() {
  url="$(git config --get remote.origin.url)"
  case "$url" in
    git@github.com:*) echo "https://github.com/${url#git@github.com:}" ;;
    ssh://git@github.com/*) echo "https://github.com/${url#ssh://git@github.com/}" ;;
    https://*) echo "$url" ;;
    *) return 1 ;;
  esac
}

# net_git <verb> <args...>: the remote goes after the verb. For fetch, the
# refspec is explicit, so the HTTPS retry still updates refs/remotes/origin/*.
net_git() {
  verb="$1"
  shift
  if out="$(GIT_TERMINAL_PROMPT=0 git "$verb" origin "$@" 2>&1)"; then
    [ -z "$out" ] || printf '%s\n' "$out"
    return 0
  fi
  if ! is_auth_failure "$out"; then
    printf '%s\n' "$out" >&2
    return 1
  fi
  echo "release-script-tester: git $verb origin failed for authentication; retrying once over HTTPS via gh" >&2
  url="$(https_url)" || die "cannot derive an HTTPS URL from origin"
  GIT_TERMINAL_PROMPT=0 git -c credential.helper= \
    -c "credential.helper=!gh auth git-credential" "$verb" "$url" "$@"
}

fetch_origin() {
  net_git fetch --no-tags +refs/heads/main:refs/remotes/origin/main >/dev/null
}

# Print "<id> <status>" for the one staged $NAME@$VERSION, or explain on stderr
# and fail. `npm stage list` takes only a package name (a name@version spec is
# EUSAGE), and its --json is an array of
# {id, packageName, version, tag, status, ...} (npm 11.19, 2026-12-01).
find_stage() {
  json="$(npm stage list "$NAME" --json 2>&1)" || {
    echo "release-script-tester: npm stage list failed:" >&2
    printf '%s\n' "$json" >&2
    return 1
  }
  found="$(printf '%s' "$json" | node -e '
    let s = "";
    process.stdin.on("data", (c) => (s += c)).on("end", () => {
      const [name, version] = process.argv.slice(1);
      const rows = JSON.parse(s);
      if (!Array.isArray(rows)) throw new Error("npm stage list --json did not return an array");
      for (const r of rows)
        if (r.packageName === name && r.version === version) console.log(r.id + " " + r.status);
    });
  ' "$NAME" "$VERSION")" || {
    echo "release-script-tester: cannot read npm stage list output:" >&2
    printf '%s\n' "$json" >&2
    return 1
  }
  count="$(printf '%s\n' "$found" | grep -c . || true)"
  if [ "$count" -eq 0 ]; then
    echo "release-script-tester: no staged $NAME@$VERSION found by npm stage list; has the workflow staged it? Rerun, or pass --stage-id" >&2
    return 1
  elif [ "$count" -gt 1 ]; then
    echo "release-script-tester: $count staged entries match $NAME@$VERSION:" >&2
    printf '%s\n' "$found" >&2
    echo "release-script-tester: pick one and pass --stage-id <id>" >&2
    return 1
  fi
  printf '%s\n' "$found"
}

# The staged version's status, from `npm stage view <id> --json`.
stage_status() {
  npm stage view "$1" --json 2>/dev/null | node -e '
    let s = "";
    process.stdin.on("data", (c) => (s += c)).on("end", () => console.log(JSON.parse(s).status));
  '
}

# ---- preflight ------------------------------------------------------------
say "preflight"

branch="$(git rev-parse --abbrev-ref HEAD)"
[ "$branch" = main ] || die "on '$branch'; release from main"

[ -z "$(git status --porcelain --untracked-files=no)" ] ||
  die "tracked files have uncommitted changes; commit or stash them"

fetch_origin || die "cannot fetch origin"
head_sha="$(git rev-parse HEAD)"
origin_sha="$(git rev-parse refs/remotes/origin/main)"
behind="$(git rev-list --count HEAD..origin/main)"
ahead="$(git rev-list --count origin/main..HEAD)"
[ "$behind" -eq 0 ] || die "main is $behind commit(s) behind origin/main; pull first"

# Ahead is fine only by this script's own release commit.
head_subject="$(git log -1 --format=%s)"
resume_version=""
case "$head_subject" in
  "chore(script-tester): release "*) resume_version="${head_subject#chore(script-tester): release }" ;;
esac
if [ "$ahead" -gt 1 ]; then
  die "main is $ahead commits ahead of origin/main; expected level or only this script's release commit"
elif [ "$ahead" -eq 1 ] && [ -z "$resume_version" ]; then
  die "main is ahead of origin/main by a commit that is not a release commit ('$head_subject')"
fi

command -v gh >/dev/null 2>&1 || die "gh is not installed"
gh auth status >/dev/null 2>&1 || die "gh is not signed in; run: gh auth login"

# CI is judged on the commit origin/main is at: a release commit of ours that is
# not pushed yet cannot have a run, and it changes only the version. When HEAD
# is that release commit, already pushed, judge the commit before it, so a rerun
# soon after the push isn't held up by CI still running on the bump.
ci_sha="$origin_sha"
if [ -n "$resume_version" ] && [ "$ahead" -eq 0 ]; then
  ci_sha="$(git rev-parse HEAD^)"
fi
ci="$(gh run list --workflow ci.yml --branch main --event push --commit "$ci_sha" --limit 1 \
  --json status,conclusion --jq '.[0] | "\(.status) \(.conclusion)"' 2>/dev/null || true)"
case "$ci" in
  "completed success") say "CI is green on $(echo "$ci_sha" | cut -c1-8)" ;;
  "" | "null null") die "no CI run found for $(echo "$ci_sha" | cut -c1-8) on main; wait for it to start, or push it" ;;
  completed*) die "latest CI run for $(echo "$ci_sha" | cut -c1-8) is not green ($ci); fix main first" ;;
  *) die "latest CI run for $(echo "$ci_sha" | cut -c1-8) has not finished ($ci); try again when it has" ;;
esac

# present iff the registry answers with exactly the version. A 404 means absent.
npm_has_version() {
  v="$1"
  if out="$(npm view "$NAME@$v" version 2>&1)"; then
    [ "$out" = "$v" ]
  else
    case "$out" in
      *E404* | *"No match found"*) return 1 ;;
      *) die "cannot ask npm about $NAME@$v: $out" ;;
    esac
  fi
}

# ---- choose the version ---------------------------------------------------
if [ -z "$VERSION" ]; then
  if [ -n "$resume_version" ] && [ "$resume_version" = "$CURRENT" ]; then
    # Nothing has landed since this release commit, so there is nothing newer to
    # release: finish it, or, once npm has it, only confirm it.
    VERSION="$CURRENT"
    if npm_has_version "$CURRENT"; then
      say "$VERSION is already published and main has nothing newer; to release anyway, pass a version"
    else
      say "resuming release $VERSION (HEAD is its release commit)"
    fi
  else
    case "$CURRENT" in
      *-*.[0-9]*)
        base="${CURRENT%.*}"
        n="${CURRENT##*.}"
        case "$n" in
          '' | *[!0-9]*) die "current version $CURRENT has no numeric prerelease counter; pass a version" ;;
        esac
        VERSION="$base.$((n + 1))"
        ;;
      *) die "current version $CURRENT is not a prerelease; pass the version to release" ;;
    esac
  fi
fi
case "$VERSION" in
  [0-9]*.[0-9]*.[0-9]*) ;;
  *) die "'$VERSION' is not a semver version" ;;
esac
TAG="$TAG_PREFIX$VERSION"
case "$VERSION" in
  *-*)
    pre="${VERSION#*-}"
    DIST_TAG="${pre%%.*}"
    ;;
  *) DIST_TAG=latest ;;
esac
say "releasing $NAME@$VERSION (tag $TAG, dist-tag $DIST_TAG)"

already_published=0
if npm_has_version "$VERSION"; then
  say "npm already has $NAME@$VERSION; skipping to the final check"
  already_published=1
fi

if [ "$already_published" -eq 0 ]; then
  # ---- bump ---------------------------------------------------------------
  if [ "$CURRENT" = "$VERSION" ]; then
    say "package.json is already at $VERSION; bump done"
  else
    say "bumping $PKG_JSON from $CURRENT to $VERSION"
    if [ "$DRY_RUN" -eq 1 ]; then
      echo "would run: edit $PKG_JSON and $LOCK, then git commit"
    else
      node -e '
        const fs = require("fs");
        const [version, pkgPath, lockPath] = process.argv.slice(1);
        const write = (p, j) => fs.writeFileSync(p, JSON.stringify(j, null, 2) + "\n");
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
        pkg.version = version;
        write(pkgPath, pkg);
        if (fs.existsSync(lockPath)) {
          const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
          const dir = require("path").dirname(pkgPath);
          if (lock.packages && lock.packages[dir] && "version" in lock.packages[dir]) {
            lock.packages[dir].version = version;
            write(lockPath, lock);
          }
        }
      ' "$VERSION" "$PKG_JSON" "$LOCK"
    fi
    if [ "$DRY_RUN" -eq 0 ]; then
      git add "$PKG_JSON"
      git diff --quiet -- "$LOCK" || git add "$LOCK"
    fi
    run git commit -m "chore(script-tester): release $VERSION"
  fi

  # ---- push main ----------------------------------------------------------
  if [ "$DRY_RUN" -eq 0 ]; then
    head_sha="$(git rev-parse HEAD)"
  fi
  if [ "$DRY_RUN" -eq 0 ] && [ "$head_sha" = "$(git rev-parse refs/remotes/origin/main)" ]; then
    say "main is already on origin"
  elif [ "$DRY_RUN" -eq 1 ]; then
    echo "would run: git push origin main (HTTPS retry via gh on authentication failure)"
  else
    say "pushing main"
    net_git push main || die "push of main failed"
  fi

  # ---- tag ----------------------------------------------------------------
  say "tagging $TAG"
  remote_tag="$(net_git ls-remote "refs/tags/$TAG" "refs/tags/$TAG^{}")" ||
    die "cannot read tags from origin"
  # The peeled line (^{}) is the commit for an annotated tag; a lightweight tag
  # has only the plain line.
  remote_commit="$(printf '%s\n' "$remote_tag" | awk -v t="refs/tags/$TAG" '$2 == t "^{}" {print $1}')"
  [ -n "$remote_commit" ] ||
    remote_commit="$(printf '%s\n' "$remote_tag" | awk -v t="refs/tags/$TAG" '$2 == t {print $1}')"
  target="$(git rev-parse HEAD)"
  if [ -n "$remote_commit" ]; then
    if [ "$remote_commit" != "$target" ]; then
      # Commits landed on main after the release commit was tagged (a fix to
      # this script, say). Carry on from the tag if it is on this release's own
      # commit and that commit is in main's history.
      git cat-file -e "$remote_commit^{commit}" 2>/dev/null &&
        git merge-base --is-ancestor "$remote_commit" HEAD &&
        [ "$(git log -1 --format=%s "$remote_commit")" = "chore(script-tester): release $VERSION" ] ||
        die "tag $TAG is on origin at $remote_commit, not at $target; resolve by hand (a new version needs a new tag)"
      target="$remote_commit"
    fi
    say "tag $TAG is already on origin at $(echo "$target" | cut -c1-8), its release commit"
  else
    if git rev-parse -q --verify "refs/tags/$TAG^{commit}" >/dev/null; then
      [ "$(git rev-parse "refs/tags/$TAG^{commit}")" = "$target" ] ||
        die "local tag $TAG points at a different commit than HEAD; delete it or resolve by hand"
      say "local tag $TAG already exists"
    else
      run git tag -a "$TAG" -m "$NAME $VERSION"
    fi
    if [ "$DRY_RUN" -eq 1 ]; then
      echo "would run: git push origin refs/tags/$TAG (HTTPS retry via gh on authentication failure)"
    else
      net_git push "refs/tags/$TAG:refs/tags/$TAG" || die "push of tag $TAG failed"
    fi
  fi

  # ---- wait for the release workflow ---------------------------------------
  say "waiting for the $WORKFLOW run for $TAG"
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "would run: gh run list --workflow $WORKFLOW --commit <sha>  (until the run appears)"
    echo "would run: gh run watch <run-id> --exit-status"
  else
    run_id=""
    tries="${POLL_TRIES:-24}"
    i=0
    while [ "$i" -lt "$tries" ]; do
      run_id="$(gh run list --workflow "$WORKFLOW" --event push --commit "$target" --limit 1 \
        --json databaseId --jq '.[0].databaseId // empty' 2>/dev/null || true)"
      [ -z "$run_id" ] || break
      i=$((i + 1))
      sleep "$POLL_SECS"
    done
    [ -n "$run_id" ] || die "no $WORKFLOW run appeared for $target; check the Actions tab, then rerun"
    say "watching run $run_id"
    if ! gh run watch "$run_id" --exit-status; then
      echo "release-script-tester: the release workflow failed; end of its failing log:" >&2
      gh run view "$run_id" --log-failed 2>&1 | tail -n 60 >&2 || true
      die "release run $run_id failed; fix it, then release a new version (npm will not restage this one if it got far enough)"
    fi
  fi

  # ---- npm sign-in ----------------------------------------------------------
  say "checking npm sign-in"
  if [ "$DRY_RUN" -eq 1 ]; then
    if npm whoami >/dev/null 2>&1; then
      echo "npm: signed in"
    else
      echo "would run: npm login"
    fi
  elif ! npm whoami >/dev/null 2>&1; then
    say "not signed in to npm; running npm login"
    npm login
    npm whoami >/dev/null 2>&1 || die "still not signed in to npm after npm login"
  fi

  # ---- approve --------------------------------------------------------------
  say "looking for the staged $NAME@$VERSION"
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "would run: npm stage list $NAME --json"
    echo "would run: npm stage view <stage-id> --json  (until it is no longer validating)"
    echo "would ask: Approve and publish $NAME@$VERSION? [y/N]"
    echo "would run: npm stage approve <stage-id>"
  else
    if [ -z "$STAGE_ID" ]; then
      found="$(find_stage)" || exit 1
      STAGE_ID="${found%% *}"
    fi
    # npm validates a freshly staged version for some minutes before it can be
    # approved; wait that out.
    tries="${POLL_TRIES:-120}"
    i=0
    status="$(stage_status "$STAGE_ID")" || die "cannot read staged version $STAGE_ID"
    while [ "$status" = validating ]; do
      i=$((i + 1))
      [ "$i" -lt "$tries" ] || die "staged version $STAGE_ID is still validating; rerun later"
      [ "$i" -gt 1 ] || say "npm is still validating staged version $STAGE_ID; waiting"
      sleep "${RELEASE_STAGE_POLL_SECS:-15}"
      status="$(stage_status "$STAGE_ID")" || die "cannot read staged version $STAGE_ID"
    done
    say "staged version $STAGE_ID (status: $status):"
    npm stage view "$STAGE_ID" 2>&1 | head -n 25 || true
    printf 'Approve and publish %s@%s? [y/N] ' "$NAME" "$VERSION"
    answer=""
    read -r answer || true
    case "$answer" in
      y | Y | yes | YES) ;;
      *) die "not approved; rerun to approve later (staged id $STAGE_ID)" ;;
    esac
    # npm prompts for the OTP itself when it can.
    if ! npm stage approve "$STAGE_ID"; then
      printf 'npm stage approve failed. One-time password to retry with (empty to give up): '
      otp=""
      old_tty="$(stty -g 2>/dev/null || true)"
      [ -z "$old_tty" ] || stty -echo
      read -r otp || true
      [ -z "$old_tty" ] || stty "$old_tty"
      echo
      [ -n "$otp" ] || die "approval failed (staged id $STAGE_ID)"
      npm stage approve "$STAGE_ID" --otp "$otp" || die "approval failed with the one-time password"
      otp=""
    fi
  fi
fi

# ---- confirm --------------------------------------------------------------
say "confirming $NAME@$VERSION on the registry"
if [ "$DRY_RUN" -eq 1 ]; then
  echo "would run: npm view $NAME@$VERSION version"
  echo "would run: npm view $NAME dist-tags.$DIST_TAG"
  echo "would print: npm install $NAME@$DIST_TAG"
  exit 0
fi
tries="${POLL_TRIES:-12}"
i=0
while :; do
  seen="$(npm view "$NAME@$VERSION" version 2>/dev/null || true)"
  tagged="$(npm view "$NAME" "dist-tags.$DIST_TAG" 2>/dev/null || true)"
  if [ "$seen" = "$VERSION" ] && [ "$tagged" = "$VERSION" ]; then
    break
  fi
  i=$((i + 1))
  [ "$i" -lt "$tries" ] || die "registry does not show $NAME@$VERSION under dist-tag $DIST_TAG yet (version: '$seen', tag: '$tagged'); rerun to check again"
  sleep "$POLL_SECS"
done
say "published $NAME@$VERSION under dist-tag $DIST_TAG"
echo "  npm install $NAME@$DIST_TAG"
echo "  npm install $NAME@$VERSION"
