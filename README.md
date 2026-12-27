# Threesome (prototype)

Anonymous 18+ three-person text chat on Cloudflare Workers. No pictures yet.

## Try it locally
    npx wrangler dev --var DEMO:1
Open the localhost address it shows in three tabs.

## Deploy
    npx wrangler deploy
Or connect this repository in the Cloudflare dashboard (Workers & Pages).
The public site will NOT let anyone in until `verifyAge` in `src/worker.js`
is connected to a real age verification provider. Never set DEMO in production.

## Before launch
- Real age verification
- Someone to review reports (Worker logs)
- Terms, privacy policy, abuse reporting process, legal advice
- Check Cloudflare's terms allow your content
