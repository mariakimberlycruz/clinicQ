#!/usr/bin/env bash
cd "$(dirname "$0")/dev-server" && PORT=${PORT:-3000} node server.js
