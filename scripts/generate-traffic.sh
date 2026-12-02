#!/usr/bin/env bash
set -euo pipefail

usage() {
  printf 'Usage: %s -l http://localhost:3000/s/CODE [-n requests] [-j parallel]\n' "$0"
  printf 'Sends requests to a local Shortly link (default: 20 requests, 20 parallel; no fixed total-request cap, maximum: 50 parallel).\n'
}

link=""
requests=20
parallel=20

while getopts ":l:n:j:h" option; do
  case "$option" in
    l) link="$OPTARG" ;;
    n)
      if [[ ! "$OPTARG" =~ ^[0-9]+$ ]]; then
        printf 'Request count must be a positive integer.\n' >&2
        exit 2
      fi
      while [[ ${#OPTARG} -gt 1 && ${OPTARG:0:1} == "0" ]]; do
        OPTARG=${OPTARG:1}
      done
      if (( ${#OPTARG} > 18 )); then
        printf 'Request count is too large for this shell.\n' >&2
        exit 2
      fi
      requests=$((10#$OPTARG))
      ;;
    j)
      if [[ ! "$OPTARG" =~ ^[0-9]{1,2}$ ]]; then
        printf 'Parallel request count must be an integer from 1 to 50.\n' >&2
        exit 2
      fi
      parallel=$((10#$OPTARG))
      ;;
    h)
      usage
      exit 0
      ;;
    :)
      printf 'Option -%s requires a value.\n' "$OPTARG" >&2
      usage >&2
      exit 2
      ;;
    \?)
      printf 'Unknown option: -%s\n' "$OPTARG" >&2
      usage >&2
      exit 2
      ;;
  esac
done
shift "$((OPTIND - 1))"

if [[ $# -ne 0 || -z "$link" ]]; then
  usage >&2
  exit 2
fi

if (( requests < 1 )); then
  printf 'Request count must be greater than zero.\n' >&2
  exit 2
fi

if (( parallel < 1 || parallel > 50 )); then
  printf 'Parallel request count must be from 1 to 50.\n' >&2
  exit 2
fi

if [[ ! "$link" =~ ^http://(localhost|127\.0\.0\.1)(:([0-9]{1,5}))?/s/[A-Za-z0-9]{6}$ ]]; then
  printf 'Only local Shortly links are allowed (http://localhost[:port]/s/CODE).\n' >&2
  exit 2
fi

port="${BASH_REMATCH[3]:-3000}"
if (( 10#$port < 1 || 10#$port > 65535 )); then
  printf 'The link has an invalid local port.\n' >&2
  exit 2
fi

if ! command -v curl >/dev/null 2>&1; then
  printf 'curl is required.\n' >&2
  exit 1
fi

printf 'Sending %d requests to %s with up to %d in parallel.\n' "$requests" "$link" "$parallel"
batch_size=1000
completed_requests=0
successful_requests=0
failed_responses=0

while (( completed_requests < requests )); do
  batch_requests=$batch_size
  remaining_requests=$((requests - completed_requests))
  if (( remaining_requests < batch_requests )); then
    batch_requests=$remaining_requests
  fi

  curl_args=(
    --parallel
    --parallel-immediate
    --parallel-max "$parallel"
    --silent
    --connect-timeout 2
    --max-time 10
  )
  for ((request_number = 0; request_number < batch_requests; request_number += 1)); do
    curl_args+=(--output /dev/null --write-out '%{http_code}\n' --url "$link")
  done

  curl_exit_code=0
  batch_summary=$(curl "${curl_args[@]}" 2>/dev/null | awk '{ if ($0 == "302") successful++; else failed++ } END { printf "%d %d", successful + 0, failed + 0 }') || curl_exit_code=$?
  read -r batch_successes batch_failures <<< "$batch_summary"
  successful_requests=$((successful_requests + batch_successes))
  failed_responses=$((failed_responses + batch_failures))
  completed_requests=$((completed_requests + batch_requests))
  printf '\rCompleted %d/%d requests.' "$completed_requests" "$requests" >&2

  if (( curl_exit_code != 0 || batch_failures > 0 )); then
    break
  fi
done
printf '\n' >&2

if (( curl_exit_code != 0 || failed_responses > 0 || successful_requests != requests )); then
  printf '%d/%d requests returned HTTP 302; %d failed or returned another status (curl status %d).\n' "$successful_requests" "$requests" "$failed_responses" "$curl_exit_code" >&2
  exit 1
fi

printf 'Done: all %d requests returned HTTP 302.\n' "$successful_requests"