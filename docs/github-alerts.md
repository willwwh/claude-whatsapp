# GitHub alerts

Get a WhatsApp message when someone is **mentioned**, **assigned** or **asked for a review** on GitHub. The message is only the link. It goes to that person, or to one WhatsApp group.

- [How it works](#how-it-works)
- [1. Add the caller to a repo](#1-add-the-caller-to-a-repo)
- [2. Tell the plugin where to send](#2-tell-the-plugin-where-to-send)
- [Using a group](#using-a-group)
- [What can be seen where](#what-can-be-seen-where)
- [Limits](#limits)
- [Nothing arrives](#nothing-arrives)

## How it works

1. A repo has a short **caller** workflow with its own settings: who to alert, and for which events.
2. The caller runs the one **shared** workflow in this repo, [`github-alerts.yml`](../.github/workflows/github-alerts.yml). It leaves a small record (a GitHub Actions artifact) in the caller's repo.
3. The plugin checks your repos once a minute, rebuilds the link and sends it from your linked WhatsApp number.

GitHub's servers can't reach the plugin directly, because it runs on your computer. So alerts go out **while the plugin is running and connected**. Until then they wait on GitHub, for 7 days by default.

## 1. Add the caller to a repo

Copy [`examples/github-alerts-caller.yml`](../examples/github-alerts-caller.yml) to `.github/workflows/github-alerts.yml` on the repo's **default branch**. Then edit its settings:

| Setting | Meaning | Default |
|---|---|---|
| `members` | GitHub usernames to alert, separated by commas. Empty means anyone. | empty |
| `alerts` | Any of `mention`, `assign`, `review_request`. | all three |
| `retention-days` | How long an alert waits for the plugin. | `7` |

Every repo uses the same shared workflow, so a fix there reaches all of them. The caller needs no secrets.

For a **public** repo, GitHub's default policy can block the `pull_request_target` event that the caller uses. If pull request alerts don't arrive, [allow that event in an Actions policy](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target), or change `pull_request_target` to `pull_request`.

## 2. Tell the plugin where to send

Run `/whatsapp:configure github-alerts`, or write `<channel-dir>/github-alerts.json` yourself:

```json
{
  "members": {
    "octocat": "+15550001111",
    "hubot": "+15550002222"
  },
  "repos": {
    "octo-org/robot": { "sendTo": "direct" },
    "octo-org/website": { "sendTo": { "group": "https://chat.whatsapp.com/AbCdEf1234567890" } }
  }
}
```

- `members` maps a GitHub username to a phone number with its country code. Only direct messages use it.
- `repos` lists the repos to check. `sendTo` is `"direct"` (the default) or one group.

Changes apply within a minute, without a restart. A newly added repo starts from that moment, so old alerts are not replayed.

The plugin also needs to read those repos. It uses the first of these that it finds:

1. The `GITHUB_ALERTS_TOKEN` environment variable. For a fine-grained token, give it read access to **Actions**.
2. The GitHub CLI's sign-in, if you ran `gh auth login`.

## Using a group

Give the plugin that one group, in either form:

- **Its invite link.** In WhatsApp, open the group, then **Invite via link**. The plugin asks WhatsApp only about the group behind that link and remembers its ID, so you can reset the link afterwards.
- **Its ID**, which ends in `@g.us`, if you already know it.

This feature never lists your groups and never joins one. The linked number must already be a member. Setting a group here also doesn't let its messages reach Claude; that is still controlled by [`/whatsapp:access`](access.md).

One event sends one message to the group, however many people it names.

## What can be seen where

| Place | Holds |
|---|---|
| The caller's repo on GitHub | GitHub usernames and the issue, pull request or comment number |
| Your computer | Phone numbers, group links and IDs, in `github-alerts.json` and `github-alerts-state.json` |
| WhatsApp | The link, without a preview |

Phone numbers and WhatsApp credentials never go to GitHub, and are not in the workflow logs.

## Limits

- Alerts arrive one to three minutes after the event.
- Like GitHub, nobody is alerted about their own actions.
- Requests to a team, and `@org/team` mentions, name no person, so they don't alert.
- A mention added by editing an old text doesn't alert.
- For pull requests from a fork, GitHub may not run workflows for **review comments**, depending on the repo's settings. Mentions in the normal conversation do work.
- The same link goes to the same chat once within about 10 minutes, so opening a pull request with an assignee and a reviewer doesn't send it twice.
- On private repos, each recorded event uses about one minute of GitHub Actions time.
- If the linked number is your own, the messages land in your chat with yourself, where WhatsApp doesn't notify you. Use a separate number or a group.

## Nothing arrives

1. Open the repo's **Actions** tab. A run named **GitHub alerts** should show an artifact starting with `wa-alert`. If there is none, check `members` and `alerts` in the caller, and that the file is on the default branch.
2. If the artifact is there, look for `github alerts:` lines in `<channel-dir>/logs/system.log`. They name the problem, such as a repo that can't be read or a missing number.
3. Check that the plugin is connected, with `/whatsapp:configure status`.
