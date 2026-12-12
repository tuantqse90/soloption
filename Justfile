# soloption — Higher/Lower options on Solana, priced by the CoinGecko API
#
# The top level aggregates the tasks that terminate and compose: build, test,
# clean. Long-running tasks (the web app, the operator service, the local
# validator) are per-component: run one directly, e.g. `just -f <dir>/Justfile
# dev`; list a component's targets with `just -f <dir>/Justfile --list`. See
# README.md.

default:
    @just --list

# --- On-chain (Anchor) ---
build-on-chain:
    @echo '{{BOLD + CYAN}}▶ on-chain · building · Anchor{{NORMAL}}'
    @just -f on-chain/Justfile build

test-on-chain:
    @echo '{{BOLD + CYAN}}▶ on-chain · testing · LiteSVM{{NORMAL}}'
    @just -f on-chain/Justfile test

# --- Off-chain (TypeScript) ---
build-off-chain:
    @echo '{{BOLD + CYAN}}▶ off-chain · building · TypeScript{{NORMAL}}'
    @just -f off-chain/Justfile build

test-off-chain:
    @echo '{{BOLD + CYAN}}▶ off-chain · testing · vitest{{NORMAL}}'
    @just -f off-chain/Justfile test

# --- Frontend (Vite + React) ---
build-frontend:
    @echo '{{BOLD + CYAN}}▶ frontend · building · Vite + React{{NORMAL}}'
    @just -f frontend/Justfile build

test-frontend:
    @echo '{{BOLD + CYAN}}▶ frontend · testing · vitest{{NORMAL}}'
    @just -f frontend/Justfile test

# The web app in one command, on http://localhost:5173. It is the frontend
# component's own `dev`: it finds the operator service through API_URL in .env,
# starts it (`just -f off-chain/Justfile dev`) when it is not running, and
# falls back to a built-in simulation when there is no chain to talk to.
# Long-running: Ctrl-C to stop. See README.md for the ways to run it.
frontend:
    @just -f frontend/Justfile dev

# A local Solana chain with the program loaded. Long-running: Ctrl-C to stop.
localnet:
    @just -f localnet/Justfile dev

# --- Localnet (solana-test-validator) ---
test-integration:
    @echo '{{BOLD + CYAN}}▶ localnet · integration test · solana-test-validator{{NORMAL}}'
    @just -f localnet/Justfile test

# --- Aggregate tasks ---
build: build-on-chain build-off-chain build-frontend
    @echo '{{BOLD + GREEN}}✓ Build complete{{NORMAL}}'

# The program first (the others read ../idl/soloption.json), then each
# component's tests, then everything together on a local validator.
test: test-on-chain test-off-chain test-frontend test-integration
    @echo '{{BOLD + BLACK + BG_GREEN}}  ✓  All tests passed  {{NORMAL}}'

clean:
    just -f on-chain/Justfile clean
    just -f off-chain/Justfile clean
    just -f frontend/Justfile clean
    just -f localnet/Justfile clean
    @echo '{{BOLD + GREEN}}✓ Clean complete{{NORMAL}}'
