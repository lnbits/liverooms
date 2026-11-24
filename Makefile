PYTHON ?= python3
NODE ?= node
CARGO ?= cargo
.PHONY: check test-unit build build-transport test-host package broadcaster

check:
	$(NODE) scripts/check.mjs
	$(NODE) --test test/*.test.mjs

test-unit: check

build:
	npm run build

build-transport:
	$(CARGO) build --manifest-path transport/Cargo.toml --release --bin liverooms-transport --locked
	$(CARGO) build --manifest-path transport/Cargo.toml --release --target wasm32-unknown-unknown --lib --locked
	wasm-bindgen transport/target/wasm32-unknown-unknown/release/liverooms_transport.wasm --target web --out-dir static/iroh --no-typescript

test-host:
	$(PYTHON) test/check_host.py

package: check build
	$(NODE) scripts/package.mjs

broadcaster:
	$(NODE) broadcaster/main.mjs
