# Security policy

Helm stores the passwords, keys and network details of every client an MSP
looks after, so security reports get priority over everything else.

## Reporting a vulnerability

Please **do not open a public issue** for a security problem.

Report it privately through GitHub instead: open the repository's
**Security** tab and choose **Report a vulnerability**. Only the maintainers
can see the report.

Useful things to include:

- what an attacker can do, and what they need first (an account, a role, a
  paired browser, network access to the server, …)
- the steps or a proof of concept
- the commit or version you tested

We aim to acknowledge a report within three working days and to agree a
disclosure date with you once a fix is ready. Please give us a reasonable
chance to ship the fix before publishing details.

## Supported versions

Only the latest commit on `main` is supported. Self-hosted installs should
stay current through Administration → Updates or `sudo ./deploy/setup.sh`.

## Scope

In scope: the Helm web application, its worker, the database migrations and
security functions under `db/sql/`, the deployment scripts under `deploy/`,
and the browser extension under `extension/`.

Out of scope: findings that need an already compromised server or database
superuser, denial of service by sheer request volume, and reports from
automated scanners without a demonstrated impact.

Please test only against an install you run yourself. Never test against
someone else's Helm server.
