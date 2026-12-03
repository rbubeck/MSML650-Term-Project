.DEFAULT_GOAL := dev

# Run `make install` once, then `make dev` with the AWS settings in frontend/.env.local.
# Run `make dev MODE=mock` for the local demo.
MODE ?= aws

.PHONY: install dev

install:
	npm ci

dev:
	npm run build --workspace @live-transcription/contracts
	npm run build --workspace @live-transcription/stream-client
	VITE_APP_MODE="$(MODE)" npm run dev --workspace @live-transcription/frontend
