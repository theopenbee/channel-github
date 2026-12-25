# openbee GitHub channel

GitHub channel for openbee, built on [`@theopenbee/channel-sdk`](https://www.npmjs.com/package/@theopenbee/channel-sdk). Mention the account in an issue or pull request, and openbee picks the request up, hands it to a worker and answers in the thread.

## Behaviour

- Polls the listed repositories with a personal access token, so openbee needs no public address or webhook. Unchanged polls use ETags and don't count against the rate limit; when GitHub rate-limits the token, polling pauses until the limit resets.
- openbee only takes requests from people with write access to the repository, the token's own account, and `allowed_users`. Anyone else is ignored, so a stranger on a public repository cannot hand work to your workers.
- A request is a comment or a new issue that mentions the token's account (`@<login>`), or any comment on an open issue that carries the conversation label (`openbee` by default). Mentions inside quotes and code don't count.
- Review comments on pull request diffs are not read; mention the account in the pull request's conversation instead.
- The first message of an issue carries its title, link, description and up to 20 earlier comments. Later messages are just the new comment. The mention of the account is dropped from the text. Each issue or pull request is one openbee session (`github:<owner>/<repo>:<number>`).
- Labelling an open issue brings it in at once, comments included; already labelled issues are brought in when the plugin first starts. The label only counts when someone with write access added it, so issue templates or workflows that add it for others bring nothing in.
- Every request that reaches openbee gets a 👀 reaction.
- Replies are posted as comments on the issue, as the token's account. They start with a hidden `<!-- openbee -->` marker and are never read back. Replies over 65,000 characters are split.
- Images uploaded to GitHub in a request, up to `max_media_size` bytes, are downloaded into openbee's media directory. Other attachments stay as links.
- GitHub's API cannot attach files to comments, so a worker's file send fails with an error telling it to send text or a link instead.
- `observe_activity` on: new issues, pull requests and comments that don't address openbee are recorded for a watcher worker instead of answered. Comments by bots and by openbee itself are skipped.
- Progress (poll cursors, handled issues and comments) is kept in the plugin data directory, so a restart doesn't handle anything twice.

## Set up

1. Pick the account openbee speaks as. A separate GitHub account invited to the repositories as a collaborator with **Write** access is clearest: people mention it, and its replies are not mistaken for yours. Your own account works too, but you can't usefully mention yourself, so use the label.
2. Signed in as that account, create a [fine-grained token](https://github.com/settings/personal-access-tokens/new) for the repositories with **Issues: Read and write** and **Pull requests: Read and write**. A classic token with the `repo` scope also works.

## Install

Install it from **Settings → Plugins → Marketplace**, or run:

```sh
openbee plugin install @theopenbee/channel-github
```

Or from a local checkout:

```sh
git clone https://github.com/theopenbee/channel-github.git
cd channel-github
npm install
openbee plugin install "$(pwd)"
```

Then fill in its settings and enable it under **Settings → Plugins** in the desktop app or the web console, or run `openbee plugin configure github`.

Settings, also accepted as `openbee plugin configure github --set key=value`:

| Key | Default | |
|---|---|---|
| `token` | | Personal access token. Required. Replies are posted as its account. |
| `repos` | | Repositories to watch, as `owner/repo`. Required. |
| `label_name` | `openbee` | On open issues with this label, every comment from someone with write access reaches openbee, no mention needed. |
| `allowed_users` | | GitHub usernames that may talk to openbee without write access. |
| `observe_activity` | `false` | Record activity that doesn't address openbee for a watcher worker. |
| `poll_interval` | `30s` | How often to poll, as a duration such as `30s` or `1m`. |
| `max_media_size` | `52428800` | Largest image, in bytes, that is downloaded. |
| `api_url` | `https://api.github.com` | For GitHub Enterprise Server: `https://<host>/api/v3`. |

The plugin never shares its token with workers. To let a worker push a fix or open a pull request, give the worker its own git and `gh` credentials in its working directory.

## Development

```sh
npm install
npm test
```

`npm install` also builds `dist/`; run `npm run build` after changing `src/`. The tests run offline against a local fake of the GitHub API.
