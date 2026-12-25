# openbee GitHub channel

GitHub channel for openbee, built on [`@theopenbee/channel-sdk`](https://www.npmjs.com/package/@theopenbee/channel-sdk). Label an issue or pull request, and openbee picks it up, hands it to a worker and answers in the thread.

## Behaviour

- Polls the listed repositories with a personal access token, so openbee needs no public address or webhook. Unchanged polls use ETags and don't count against the rate limit; when GitHub rate-limits the token, polling pauses until the limit resets.
- Only the accounts in `allowed_users` can reach openbee. An open issue or pull request comes in once one of them adds the trigger label (`openbee` by default). After that, every comment they write on it comes in too, no mention needed.
- Who added the label is read from the issue's history. A label added by anyone else, a bot, an issue template or a workflow brings nothing in; to take such an issue, an allowed account removes the label and adds it again.
- Comments from accounts outside `allowed_users` never reach openbee, even on a labelled issue and even with write access to the repository. Mentions do nothing.
- Review comments on pull request diffs are not read; comment in the pull request's conversation instead.
- The first message of an issue carries its title, link, description and up to 20 earlier comments. Later messages are just the new comment. Each issue or pull request is one openbee session (`github:<owner>/<repo>:<number>`).
- Issues already labelled by an allowed account are brought in when the plugin first starts. Closing an issue stops it; reopening it resumes.
- Every request that reaches openbee gets a 👀 reaction.
- Replies are posted as comments on the issue, as the token's account. They start with a hidden `<!-- openbee -->` marker and are never read back. Replies over 65,000 characters are split.
- Images uploaded to GitHub in a request, up to `max_media_size` bytes, are downloaded into openbee's media directory. Other attachments stay as links.
- GitHub's API cannot attach files to comments, so a worker's file send fails with an error telling it to send text or a link instead.
- `observe_activity` on: new issues, pull requests and comments that don't reach openbee are recorded for a watcher worker instead of answered. Comments by bots and by openbee itself are skipped.
- Progress (poll cursors, handled issues and comments) is kept in the plugin data directory, so a restart doesn't handle anything twice.

## Set up

1. Pick the account openbee replies as. Your own account works; a separate account invited to the repositories keeps the replies apart from yours.
2. Signed in as that account, create a [fine-grained token](https://github.com/settings/personal-access-tokens/new) for the repositories with **Issues: Read and write** and **Pull requests: Read and write**. A classic token with the `repo` scope also works.
3. Create the trigger label in each repository.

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
| `allowed_users` | | GitHub usernames whose labels and comments reach openbee. Required. |
| `label_name` | `openbee` | The trigger label. |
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
