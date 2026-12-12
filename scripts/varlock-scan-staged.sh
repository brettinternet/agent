#!/usr/bin/env bash
set -euo pipefail

args=(-p .env.schema)
if [[ -f .env.local ]]; then
  args+=(-p .env.local)
fi

exec mise exec varlock -- varlock scan "${args[@]}" --staged
