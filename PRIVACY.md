# Privacy

Asked & Answered is a Forge app. It runs on Atlassian's infrastructure and stores its data in the Forge storage of the site it is installed on.

## What it stores (Forge SQL and Key-Value Store, per installation)

- **Questions**: the question text, the Atlassian account ID of the person who asked, the channel (work item, panel, Rovo chat, MCP), the work item it lives on, its status and timestamps.
- **Asks**: the account ID of each colleague who was asked, why (titles and keys of related work items and pages the asker could see), and whether they answered.
- **Answers**: the answer text, the account ID and display name of the person who answered, links to the sources and the Confluence page it was saved to, and when it was last confirmed.
- **Settings**: the Jira space and Confluence space to use, and a few numbers (how long to wait, how many open questions per person).

Answers are also written to Confluence as ordinary pages, which follow that space's permissions.

## What leaves the site

- **Nothing to third parties.** Model calls use Forge LLM, which is hosted by Atlassian.
- **The Jira remote agent** reaches the app through a small relay (`relay/`). The relay passes each request from Jira to the app's own web trigger and back. It stores nothing and logs only method names, site IDs, task IDs and timings, never message content or tokens.

## Who can see what

- Searches run as the person asking, so they only see sources they could already open.
- Colleagues are only asked on work items they can open.
- Logs contain IDs, stages and counts only.

## Deleting data

Uninstalling the app removes its Forge storage for that site. Answer pages written to Confluence stay in Confluence and can be deleted there like any page. The sample data loader removes everything it created with one click.

## Contact

Open an issue in this repository.
