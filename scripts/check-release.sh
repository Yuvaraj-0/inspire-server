#!/usr/bin/env bash
# Run from a clean pair of sibling source trees, each installed with npm ci.
set -euo pipefail
cd "$(dirname "$0")/../.."
test -f server/package-lock.json && test -f client/package-lock.json || exit 1
: "${RELEASE_TEST_PORT:?Set the port of a disposable local MongoDB replica set}"
[[ "$RELEASE_TEST_PORT" =~ ^[0-9]{4,5}$ ]] && [[ "$RELEASE_TEST_PORT" != 27288 && "$RELEASE_TEST_PORT" != 27017 ]] || exit 1
export DOTENV_CONFIG_PATH=/dev/null
export RELEASE_DIST="$(mktemp -d)"
export RELEASE_WEB_PORT="${RELEASE_WEB_PORT:-31288}"
unset SESSION_ONLY PLATFORM_ONLY SELLER_TOOLS_ONLY TEMPLATES_ONLY PREMIUM_ONLY CHECKOUT_ONLY LOGO_ONLY ACCOUNT_ONLY PLANS_ONLY BILLING_CARDS_ONLY
unset MONGODB_URI DEV_PLAN_SWITCHING STORE_TEST_MERCHANTS EMAIL_ENABLED AI_ENABLED NODE_ENV
unset PARTNER_ONLY RAZORPAY_PARTNER_MODE RAZORPAY_PARTNER_CLIENT_ID RAZORPAY_PARTNER_CLIENT_SECRET
unset RAZORPAY_PARTNER_WEBHOOK_SECRET RAZORPAY_PARTNER_TOKEN_KEY
npm --prefix server test
npm --prefix client run typecheck
npm --prefix client test
npm --prefix client run lint
VITE_BASE_URL=http://127.0.0.1:31287 npm --prefix client run build -- --outDir "$RELEASE_DIST"
npm --prefix client run test:release
node server/scripts/rehearsal.mjs
echo "Disposable test build only. Never publish $RELEASE_DIST."
