#!/usr/bin/env bash
# Runs ON the application server as root (sent by GitHub Actions through AWS Systems Manager):
#   release.sh <commit sha>
# Builds the lead server image from the uploaded release (s3://<bucket>/releases/website-api/<sha>.tar.gz), switches
# the "api" service in /opt/smriti-website to it, checks it answers, keeps the previous image for a quick rollback
# (PREV_API_TAG in .env). Settings stay on the server in /opt/smriti-website/api.env (never in GitHub).
set -euo pipefail
SHA="${1:?commit sha}"; TAG="${SHA:0:12}"
DIR=/opt/smriti-website
BUCKET="${BUCKET:-smriti-crm-539073534061}"
export AWS_DEFAULT_REGION=ap-south-1
cd "$DIR"
[[ -f api.env && -f docker-compose.yml ]] || { echo "Missing $DIR/api.env or docker-compose.yml"; exit 1; }
SRC="$(mktemp -d)"; trap 'rm -rf "$SRC"' EXIT
aws s3 cp --only-show-errors "s3://$BUCKET/releases/website-api/$SHA.tar.gz" "$SRC/r.tgz"
tar -xzf "$SRC/r.tgz" -C "$SRC" && rm -f "$SRC/r.tgz"
nice -n 10 docker build -q -f "$SRC/deploy/Dockerfile.aws" -t "smriti-leadserver:$TAG" "$SRC" >/dev/null
PREV="$(grep -s '^API_TAG=' .env | cut -d= -f2 || true)"
{ echo "API_TAG=$TAG"; [[ -n "$PREV" && "$PREV" != "$TAG" ]] && echo "PREV_API_TAG=$PREV"; } > .env
docker compose up -d api
# Alive = the server answers HTTP on its port (any status) within 60 s; otherwise roll back.
for i in $(seq 1 30); do
  code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:5000/ || true)
  [[ "$code" != "000" ]] && break; sleep 2
done
if [[ "$code" == "000" ]]; then
  echo "lead server $TAG does not answer — rolling back to ${PREV:-none}"
  if [[ -n "$PREV" ]]; then echo "API_TAG=$PREV" > .env; docker compose up -d api; fi
  exit 1
fi
echo "lead server $TAG answers ($code)"
# Keep this image and the previous one only.
docker images smriti-leadserver --format '{{.Tag}}' | grep -vE "^($TAG|${PREV:-none})$" | xargs -r -I{} docker rmi -f smriti-leadserver:{} >/dev/null 2>&1 || true
