# Public read-only demo

The separate Worker serves the UI and an immutable library on a custom domain.
Only GET and HEAD are accepted. It has no D1, R2, AI or cron bindings.
The build uses the integration harness to populate temporary local D1 and
capture JSON. Search uses literal substring matching. Browser preferences
and local reading position can still change on the visitor’s device.

Run locally from the repository root with Node 24 and Python 3.

```sh
npm ci
npm run build:ui
node demo/build.mjs
node --test demo/test.mjs
npx wrangler dev --config wrangler.demo.json
```

The GitHub environment `demo` uses `WORKER_NAME=serialstead-demo`,
`APP_NAME=Serialstead Demo` and `DEPLOY_HOSTNAME` (a bare serialstead-demo subdomain).
Use a token with Workers Scripts edit and Zone read permissions for the
account hosting that zone. For a local deployment, export these variables
and run `bash demo/deploy.sh` after building the library. The workflow uses separate secret names
to avoid falling back to production credentials.

```sh
gh secret set DEMO_CLOUDFLARE_ACCOUNT_ID --env demo
gh secret set DEMO_CLOUDFLARE_API_TOKEN --env demo
gh workflow run demo.yml --ref main
```

Run the workflow once it is on main. Subsequent matching pushes to main
redeploy automatically. The run summary contains the public URL.

## Text sources

Project Gutenberg identifies the English and Chinese texts as public domain in the
United States. Check local copyright terms before hosting elsewhere.
The copies omit distribution notices, front matter and illustration captions.
Chapter headings are normalized for the reader.

- [Alice’s Adventures in Wonderland](https://www.gutenberg.org/ebooks/11) by Lewis Carroll
- [Frankenstein](https://www.gutenberg.org/ebooks/84) by Mary Shelley
- [Pride and Prejudice](https://www.gutenberg.org/ebooks/1342) by Jane Austen
- [西遊記](https://www.gutenberg.org/ebooks/23962) by 吳承恩, original Chinese
- [坊っちゃん](https://www.aozora.gr.jp/cards/000148/card752.html) by 夏目漱石, original Japanese with ruby readings and editorial notes omitted. See [Aozora Bunko reuse guidance](https://www.aozora.gr.jp/guide/kijyunn.html).

## Historical artwork

- [Arthur Rackham’s Alice](https://www.gutenberg.org/ebooks/28885), cover and The Pool of Tears in chapter 2.
- [Hugh Thomson’s Pride and Prejudice](https://www.gutenberg.org/ebooks/1342), peacock cover and Reading Jane’s Letters in chapter 34.
- [Eighteenth-century Journey to the West woodblock](https://commons.wikimedia.org/wiki/File:Journey.jpg), used as the cover.
