# Contributing

Thanks for wanting to improve Redesigner. Bug reports, ideas and pull requests are all welcome.

## Running it locally

```bash
cp .env.example .env   # add your OpenRouter key
npm start
```

There is no build step and there are no dependencies. Please keep it that way unless a dependency is clearly worth it: being able to clone and run with nothing but Node is a feature.

## Where things live

- `server.js`: the HTTP server, the OpenRouter calls, and run storage under `runs/`.
- `lib/research.js`: the crawler that turns a site into the brief the models receive.
- `public/index.html`: the whole UI, in one file with no framework.
- `prompt.md`, `prompt-seed.md`, `prompt-critique.md`: the prompt templates.

## Pull requests

- Keep each pull request to one change, and say what you tested by hand. There is no test suite yet.
- If you change a prompt template, include a before and after from a real run, because prompt changes are hard to judge from the diff alone.
- Model-written pages are untrusted. Anything that touches how they are served must keep them sandboxed and unable to reach the local API.

## Reporting a security problem

Please do not open a public issue. Use GitHub's "Report a vulnerability" button on the repository's Security tab instead.
