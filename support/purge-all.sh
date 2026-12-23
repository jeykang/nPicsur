#!/bin/bash

pnpm --filter picsur-shared purge
pnpm --filter picsur-frontend purge
pnpm --filter picsur-backend purge
rm -rf ./worker/target

pnpm devdb:remove
pnpm purge
