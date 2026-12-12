#!/usr/bin/env bash
# =============================================================================
# Helm — the host updater
#
# Installs an update somebody asked for on Administration → Updates. Run once a
# minute, as root, by the helm-updater systemd timer that deploy/setup.sh
# installs; setup.sh copies this file to /usr/local/sbin/helm-updater and
# passes the checkout's path in HELM_REPO_ROOT.
#
# Each run:
#
#   1. Says it is alive (helm_updater.last_seen_at), so the page knows a
#      request will be picked up and offers the button.
#   1b. If somebody changed the repository on that page (1430), checks the new
#      address and, when it passes, points the checkout's origin at it.
#   2. Takes the oldest due request, if any, and marks it running.
#   3. Fetches the branch named in .env (HELM_UPDATE_BRANCH, default main) and
#      refuses the requested commit unless it is on that branch.
#   4. Fast-forwards the checkout to it, as the checkout's owner.
#   5. Runs ./deploy/setup.sh --yes, which keeps every answer already in .env,
#      and copies the tail of its output into the request as it goes.
#   6. Records succeeded or failed.
#
# WHY THIS IS ON THE HOST AND NOT IN A CONTAINER. Rebuilding the stack needs
# the Docker socket and the checkout, and anything holding the socket is root
# on this machine. The web tier holds decrypted credentials and talks to the
# internet; it must not also be able to do that. This script reads two tables
# through `docker compose exec postgres psql` and accepts from them a commit
# hash and a GitHub "owner/name", nothing more: no command, no branch and no
# URL comes from the database. The name is checked against GitHub's naming
# rules here, again, and the address is always https://github.com/<name>.git,
# built by this script. And the page can only FOLLOW A RENAME: a new name is
# used only when GitHub itself says it is the same repository as the one the
# checkout already pulls from (the same numeric repository id, which a rename
# or transfer keeps and a fork or any other repository does not). Pointing
# Helm at a different repository stays a change made on this server, by hand.
#
# Running it by hand is fine: `sudo HELM_REPO_ROOT=/opt/lake-effect-helm
# /usr/local/sbin/helm-updater`. It does nothing when nothing is due.
# =============================================================================
set -euo pipefail

REPO_ROOT=${HELM_REPO_ROOT:-$(cd "$(dirname "$0")/.." && pwd)}
cd "$REPO_ROOT"

LOCK=/run/lock/helm-updater.lock
LOG_DIR=/var/log/helm-updater
mkdir -p "$(dirname "$LOCK")"

# One at a time. A run that is still installing holds this for the whole
# install, so the timer's next tick simply exits.
exec 9>"$LOCK"
flock -n 9 || exit 0

[ -f docker-compose.yml ] || { echo "helm-updater: $REPO_ROOT is not a Helm checkout" >&2; exit 1; }

# psql inside the postgres container, as the superuser, reading the script
# from stdin so `-v` variables are interpolated (:'name' quotes them safely —
# nothing from the database or git is ever pasted into SQL text).
sql() {
  local script=$1; shift
  printf '%s\n' "$script" | docker compose exec -T postgres \
    sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" exec psql -U postgres -d helm -X -q -t -A -v ON_ERROR_STOP=1 "$@"' sh "$@"
}

env_value() {
  [ -f .env ] || return 0
  awk -v k="$1" 'index($0, k "=") == 1 { v = substr($0, length(k) + 2); gsub(/^"|"$/, "", v); print v; exit }' .env
}

# git runs as whoever owns the checkout. Run as root, a fetch leaves root-owned
# objects in .git and the next `git pull` by the person who normally runs it
# fails with "insufficient permission".
owner=$(stat -c %U "$REPO_ROOT")
as_owner() {
  if [ "$owner" = root ]; then "$@"; else runuser -u "$owner" -- "$@"; fi
}

# --- 1. alive ----------------------------------------------------------------
# Quietly nothing when the stack is down or 1210 has not been applied yet:
# there is nobody to tell and nothing to do.
sql "INSERT INTO helm_updater (id, last_seen_at, host) VALUES (1, now(), :'host')
     ON CONFLICT (id) DO UPDATE SET last_seen_at = now(), host = EXCLUDED.host;" \
  -v host="$(hostname 2>/dev/null || echo unknown)" >/dev/null 2>&1 || exit 0

# A request left 'running' belongs to a run that died — the host rebooted, or
# the unit was stopped. We hold the lock, so no live run owns it.
sql "UPDATE helm_update SET status = 'failed', finished_at = now(),
            error = 'The updater stopped before this finished (the server restarted, or the updater was stopped). Check the version on the Updates page, and run sudo ./deploy/setup.sh on the server if it did not complete.'
      WHERE status = 'running';" >/dev/null

# GitHub's numeric id for owner/name, following a rename's redirect. Asked by
# this script, of GitHub, never taken from the database. The JSON is read by
# Postgres (the one JSON parser this host is sure to have), passed as a
# variable, never pasted into SQL. Exit 2 when GitHub says there is no such
# public repository; 1 when it could not be asked (try again later).
github_repo_id() {
  local token body code
  local -a auth=()
  token=$(env_value HELM_UPDATE_GITHUB_TOKEN)
  [ -n "$token" ] && auth=(-H "Authorization: Bearer $token")
  body=$(curl -sSL --max-time 20 --proto '=https' --proto-redir '=https' -w '\n%{http_code}' \
           -H 'Accept: application/vnd.github+json' -H 'User-Agent: Havron-Helm-updater' \
           "${auth[@]}" "https://api.github.com/repos/$1" 2>/dev/null) || return 1
  code=${body##*$'\n'}
  body=${body%$'\n'*}
  [ "$code" = 404 ] && return 2
  [ "$code" = 200 ] || return 1
  sql "SELECT (:'body')::jsonb ->> 'id';" -v body="$body" 2>/dev/null
}

# --- 1b. where updates come from (1430) --------------------------------------
# Only when the Updates page saved a repository and the updater has not looked
# at it yet (state 'pending'). No row: .env and origin are left as they are.
apply_source() {
  local row repo state branch url current cur_repo head old_id new_id
  row=$(sql "SELECT repo || ' ' || state FROM helm_update_source WHERE id = 1;" 2>/dev/null) || return 0
  [ -n "$row" ] || return 0
  read -r repo state <<< "$row"
  [ "$state" = pending ] || return 0

  source_result() {
    sql "UPDATE helm_update_source SET state = :'state', checked_at = now(), error = nullif(:'error', '')
          WHERE id = 1 AND repo = :'repo';" \
      -v state="$1" -v error="${2:-}" -v repo="$repo" >/dev/null 2>&1 || true
    echo "helm-updater: repository $repo: $1${2:+ ($2)}"
  }

  # The database checked the name too; this script does not rely on that.
  if ! [[ "$repo" =~ ^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$ ]] \
     || [[ "$repo" =~ /\.{1,2}$ ]] || [[ "${repo,,}" == *.git ]]; then
    source_result failed "that is not a GitHub repository name"
    return 0
  fi
  url="https://github.com/$repo.git"

  current=$(as_owner git remote get-url origin 2>/dev/null || true)
  case "$current" in
    https://github.com/*)     cur_repo=${current#https://github.com/} ;;
    https://www.github.com/*) cur_repo=${current#https://www.github.com/} ;;
    git@github.com:*)         cur_repo=${current#git@github.com:} ;;
    ssh://git@github.com/*)   cur_repo=${current#ssh://git@github.com/} ;;
    *)                        cur_repo= ;;
  esac
  cur_repo=${cur_repo%/}; cur_repo=${cur_repo%.git}
  if [ -n "$cur_repo" ] && [ "${cur_repo,,}" = "${repo,,}" ]; then
    # Already pulling from there (perhaps over SSH, which is left alone).
    source_result applied
    return 0
  fi

  # Only a rename or transfer of the repository the checkout pulls from now.
  if [ -z "$cur_repo" ]; then
    source_result failed "the server's checkout does not pull from a GitHub repository (${current:-no origin}), so Helm cannot tell whether $repo is the same one. To change it, on the server: git remote set-url origin $url"
    return 0
  fi
  if ! command -v curl >/dev/null 2>&1; then
    source_result failed "curl is not installed on the server, so Helm cannot ask GitHub whether $repo is the same repository as $cur_repo. Install curl (sudo apt install curl) and save the repository again on the Updates page."
    return 0
  fi
  local rc=0
  new_id=$(github_repo_id "$repo") || rc=$?
  if [ "$rc" = 2 ]; then
    source_result failed "GitHub has no public repository called $repo. The server still updates from $cur_repo."
    return 0
  fi
  old_id=$(github_repo_id "$cur_repo" || true)
  if ! [[ "$old_id" =~ ^[0-9]+$ && "$new_id" =~ ^[0-9]+$ ]]; then
    # GitHub down or rate-limiting: stay pending and try again next minute.
    echo "helm-updater: GitHub did not say what $cur_repo and $repo are; will try again"
    return 0
  fi
  if [ "$old_id" != "$new_id" ]; then
    source_result failed "$repo is a different GitHub repository from $cur_repo, not the same one renamed or moved. Helm only follows a rename from the Updates page. To switch to another repository, on the server: git remote set-url origin $url"
    return 0
  fi

  branch=$(env_value HELM_UPDATE_BRANCH); branch=${branch:-main}
  if ! as_owner timeout 60 env GIT_TERMINAL_PROMPT=0 git ls-remote --exit-code "$url" "refs/heads/$branch" >/dev/null 2>&1; then
    source_result failed "https://github.com/$repo did not answer, is not public, or has no $branch branch. The server still updates from ${current:-its old address}."
    return 0
  fi
  if ! as_owner timeout 600 env GIT_TERMINAL_PROMPT=0 git fetch --quiet "$url" "refs/heads/$branch" >/dev/null 2>&1; then
    source_result failed "could not fetch $branch from https://github.com/$repo. The server still updates from ${current:-its old address}."
    return 0
  fi
  head=$(as_owner git rev-parse HEAD 2>/dev/null || true)
  if [ -z "$head" ] || ! as_owner git merge-base --is-ancestor "$head" FETCH_HEAD 2>/dev/null; then
    source_result failed "$branch on https://github.com/$repo does not contain the version this server is running (${head:0:7}), so it is not the same project. The server still updates from ${current:-its old address}."
    return 0
  fi

  if [ -n "$current" ]; then
    as_owner git remote set-url origin "$url" || { source_result failed "git remote set-url origin failed"; return 0; }
  else
    as_owner git remote add origin "$url" || { source_result failed "git remote add origin failed"; return 0; }
  fi
  # So origin/<branch> is the new remote's straight away.
  as_owner timeout 600 env GIT_TERMINAL_PROMPT=0 git fetch --quiet origin "$branch" >/dev/null 2>&1 || true
  source_result applied
}
apply_source || true

# --- 2. anything due? --------------------------------------------------------
claimed=$(sql "UPDATE helm_update SET status = 'running', started_at = now(), stage = 'Fetching'
                WHERE id = (SELECT id FROM helm_update
                             WHERE status = 'scheduled' AND scheduled_for <= now()
                             ORDER BY scheduled_for LIMIT 1 FOR UPDATE SKIP LOCKED)
            RETURNING id || ' ' || target_commit;")
[ -n "$claimed" ] || exit 0
read -r id target <<< "$claimed"

mkdir -p "$LOG_DIR"
chmod 0700 "$LOG_DIR"
log_file="$LOG_DIR/$(date -u +%Y%m%dT%H%M%SZ)-${id}.log"
: > "$log_file"

stage() {
  sql "UPDATE helm_update SET stage = :'stage' WHERE id = :'id';" -v id="$id" -v stage="$1" >/dev/null || true
}
push_log() {
  sql "UPDATE helm_update SET log = :'log' WHERE id = :'id';" \
    -v id="$id" -v log="$(tail -c 60000 "$log_file")" >/dev/null 2>&1 || true
}
finish() {
  local status=$1 error=${2:-}
  local head
  head=$(as_owner git rev-parse HEAD 2>/dev/null || true)
  # setup.sh may have just recreated the postgres container, so keep trying
  # for a couple of minutes rather than leave the request saying "running".
  local attempt
  for attempt in $(seq 1 24); do
    if sql "UPDATE helm_update
               SET status = :'status', finished_at = now(), stage = NULL,
                   to_commit = nullif(:'head', ''), error = nullif(:'error', ''), log = :'log'
             WHERE id = :'id';" \
         -v id="$id" -v status="$status" -v head="$head" -v error="${error:0:1900}" \
         -v log="$(tail -c 60000 "$log_file")" >/dev/null 2>&1; then
      return 0
    fi
    sleep 5
  done
  echo "helm-updater: could not record the result of update $id" >&2
}

fail() {
  printf '\nhelm-updater: %s\n' "$1" >> "$log_file"
  finish failed "$1"
  exit 1
}

# --- 3. fetch and check the commit ------------------------------------------
# The table's CHECK constraint already holds target_commit to 40 hex digits.
# Checked here as well, so nothing from the database reaches git unless it is
# a full commit id, whatever that constraint says in future.
[[ $target =~ ^[0-9a-f]{40}$ ]] || fail "the requested update does not name a full commit id"

branch=$(env_value HELM_UPDATE_BRANCH); branch=${branch:-main}
from=$(as_owner git rev-parse HEAD 2>>"$log_file") || fail "this is not a git checkout"
sql "UPDATE helm_update SET from_commit = :'from' WHERE id = :'id';" -v id="$id" -v from="$from" >/dev/null || true

printf '$ git fetch origin %s\n' "$branch" >> "$log_file"
as_owner git fetch --quiet origin "$branch" >> "$log_file" 2>&1 \
  || fail "could not fetch $branch from GitHub (see the log below)"

as_owner git cat-file -e "${target}^{commit}" 2>/dev/null \
  || fail "commit ${target:0:7} is not on origin/$branch"
as_owner git merge-base --is-ancestor "$target" "origin/$branch" \
  || fail "commit ${target:0:7} is not on origin/$branch, so it was not installed"

# --- 4. fast-forward ---------------------------------------------------------
if [ "$from" != "$target" ]; then
  stage 'Pulling'
  printf '$ git merge --ff-only %s\n' "${target:0:7}" >> "$log_file"
  as_owner git merge --ff-only "$target" >> "$log_file" 2>&1 \
    || fail "the checkout on the server has changes of its own, so it could not be moved to ${target:0:7}. Run git status in $REPO_ROOT."
fi

# --- 5. setup.sh -------------------------------------------------------------
stage 'Building and restarting'
printf '\n$ ./deploy/setup.sh --yes\n' >> "$log_file"
./deploy/setup.sh --yes >> "$log_file" 2>&1 &
setup_pid=$!
# Copy the tail into the request every few seconds so the page can show it.
# The web service restarts part way through; the page waits for it.
while kill -0 "$setup_pid" 2>/dev/null; do
  sleep 5
  push_log
done
if wait "$setup_pid"; then
  finish succeeded
else
  fail "setup.sh did not finish (see the log below). The code was updated to ${target:0:7}; fix the problem and run sudo ./deploy/setup.sh on the server."
fi
