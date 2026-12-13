# Hardened non-root agent container image for FactoryFactoryImpl (`sandbox.agent_image`).
#
# Build (defaults to Claude Code on Node 26 Active LTS):
#   docker build -f docker/agent.Dockerfile -t ffimpl-agent:node26 .
#
# Optional build args to choose which CLI coding agents are installed:
#   --build-arg INSTALL_CLAUDE=1
#   --build-arg INSTALL_CODEX=1
#   --build-arg INSTALL_GEMINI=1
#
# Configure in factory.yml:
#   sandbox:
#     plugin: docker
#     image: node:26-alpine
#     agent_image: ffimpl-agent:node26
#     network: none
#     read_only: true
#     cleanup: true

FROM node:26-alpine

ARG INSTALL_CLAUDE=1
ARG INSTALL_CODEX=0
ARG INSTALL_GEMINI=0
ARG CLAUDE_CODE_VERSION=1
ARG CODEX_VERSION=0
ARG GEMINI_CLI_VERSION=0

RUN apk add --no-cache git ripgrep ca-certificates

RUN if [ "$INSTALL_CLAUDE" = "1" ]; then npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}"; fi \
 && if [ "$INSTALL_CODEX" = "1" ]; then npm install -g "@openai/codex@${CODEX_VERSION}"; fi \
 && if [ "$INSTALL_GEMINI" = "1" ]; then npm install -g "@google/gemini-cli@${GEMINI_CLI_VERSION}"; fi \
 && npm cache clean --force

# Run as unprivileged `node` user (UID 1000) with read-only rootfs + /tmp tmpfs at runtime
USER node
WORKDIR /workspace
