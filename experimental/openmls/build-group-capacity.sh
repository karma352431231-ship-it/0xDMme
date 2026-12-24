#!/bin/sh
set -eu

cd "$(dirname "$0")/../.."
fixture="$PWD/.local/openmls-group-capacity"
mkdir -p "$fixture/assets"
CARGO_TARGET_DIR="$fixture/target" cargo build --locked --release \
  --target wasm32-unknown-unknown \
  --manifest-path experimental/openmls/draft-08/Cargo.toml \
  --features group-capacity-probe
"${OPENMLS_WASM_BINDGEN:-wasm-bindgen}" \
  "$fixture/target/wasm32-unknown-unknown/release/zeroxdmme_openmls_lab.wasm" \
  --target web --out-dir "$fixture/assets" --out-name openmls-capacity
