#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
cargo component build --locked --release --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/servo_dsh.wasm public/chat.wasm
