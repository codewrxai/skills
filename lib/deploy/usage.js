'use strict';

const AGENT_RULE = `Agents
  Run a real deploy only when the user asked for that deploy. --dry-run is always
  safe: it writes nothing, here or on the server.`;

const OVERVIEW = `
codewrx deploy — upload a folder to a website, on Amazon S3 or an FTP server

Only new and changed files are uploaded. The plan is shown first, and nothing is
sent before you answer the question. Files on the server are never deleted.

Usage
  codewrx deploy aws [options]          deploy to Amazon S3, then refresh CloudFront
  codewrx deploy ftp [options]          deploy to an FTP server
  codewrx deploy targets                list the targets in deploy.json
  codewrx deploy login aws|ftp          save a login on this computer
  codewrx deploy logout aws|ftp         remove a saved login
  codewrx deploy init                   write a starter deploy.json
  codewrx deploy manifest --folder <f>  build or check content-manifest.json
  codewrx deploy invalidate             refresh CloudFront without a deploy
  codewrx deploy help <command>         every option of one command

Examples
  codewrx deploy aws --folder ./dist --bucket my-bucket --region us-east-1 \\
                     --remote-path mygame --cloudfront E1234567890 --host https://www.example.com
  codewrx deploy ftp --folder ./dist --address ftp://ftp.example.com/public_html/mygame \\
                     --username me --host https://www.example.com/mygame
  codewrx deploy aws --target "Production" --dry-run
  codewrx deploy ftp --target "Production" --folder ./dist --yes

deploy.json
  Named targets, shared with the Unity exporter. It is looked for in the current
  folder, then in Assets/[Config] of the Unity project around it. An option always
  wins over the target's value. See \`codewrx deploy help aws\` for the fields.

Logins
  The first deploy to a bucket or FTP address asks for its keys or password, and
  saves them in ~/.codewrx/deploy-credentials.json, readable only by you. Use
  \`codewrx deploy login\` to replace them. They are never options and never belong
  in deploy.json.

${AGENT_RULE}

Exit codes
  0 done, 1 failed or cancelled, 2 wrong usage or no answer to the question
`;

const SHARED_OPTIONS = `Options for both platforms
  --config <file>         Use this deploy.json
  --exclude <pattern>     Leave files out, e.g. "*.map" or "docs/**"; may be repeated
  --dry-run               Show the plan with every file; write nothing
  --yes                   Do not ask "Deploy now?" (needed in scripts)
  --force                 Upload every file, also the unchanged ones
  --rehash                Read every local file again instead of trusting its date
  --no-manifest           Do not check or rebuild content-manifest.json
  --json                  Print one JSON object
  -h, --help              Show this help`;

const AWS_USAGE = `
codewrx deploy aws — deploy a folder to Amazon S3

Usage
  codewrx deploy aws --bucket <name> --folder <folder> [options]
  codewrx deploy aws --target <name> [options]

Options                   deploy.json field
  --target <name>         deployType    Target to use; not needed when there is only one
  --bucket <name>         bucketName    The bucket's plain name
  --region <region>       regionName    us-east-1 or the exporter's USEast1. A region
                                        newer than this version gives a warning
  --remote-path <path>    remotePath    Folder in the bucket; empty is the whole bucket
  --cloudfront <id>       cloudFront    Distribution to refresh after the upload
  --host <url>            hostAddress   Public address, to show where the site is
  --folder <folder>       sourceFolder  Local folder to upload
  --profile <name>        profile       Use the keys of this profile in
                                        ~/.aws/credentials instead of a saved login
  --endpoint <url>        endpoint      Other storage that speaks the S3 protocol
  --cache-control <value> cacheControl  Browser cache time of content files; pages and
                                        manifests are then always checked for changes.
                                        Applies to uploaded files: --force changes all
  --acl <acl>             acl           Ready-made permission, e.g. public-read
  --no-invalidate         invalidate    Do not refresh CloudFront (field: false)
                          exclude       List of patterns, added to --exclude

${SHARED_OPTIONS}

Keys, in this order
  The profile named with --profile; else AWS_ACCESS_KEY_ID and
  AWS_SECRET_ACCESS_KEY (and AWS_SESSION_TOKEN); else the login saved for the bucket.
  With none of them you are asked once, and the keys are saved for that bucket.
  An SSO or role profile needs its keys exported first:
  eval "$(aws configure export-credentials --profile <name> --format env)"

AWS permissions needed
  s3:ListBucket on the bucket; s3:GetObject and s3:PutObject on its files;
  cloudfront:CreateInvalidation on the distribution; s3:PutObjectAcl only for --acl

Examples
  codewrx deploy aws --target "Production" --dry-run
  codewrx deploy aws --target "Production" --yes
  codewrx deploy aws --folder ./dist --bucket my-bucket --region us-east-1 \\
                     --remote-path mygame --cloudfront E1234567890 --host https://www.example.com
  codewrx deploy aws --folder ./dist --bucket my-bucket --cache-control "public, max-age=3600" --force

${AGENT_RULE}
`;

const FTP_USAGE = `
codewrx deploy ftp — deploy a folder to an FTP server

Usage
  codewrx deploy ftp --address ftp://server[:port]/folder --folder <folder> [options]
  codewrx deploy ftp --target <name> [options]

Options                   deploy.json field
  --target <name>         deploy        Target to use; not needed when there is only one
  --address <address>     address       ftp://server[:port]/folder, below the login folder.
                                        ftp://server/%2Ffolder starts at the server's root.
                                        Write "@" in a folder name as %40
  --username <name>       username      Login name
  --host <url>            host          Public address of the deployed folder, to show it
  --folder <folder>       folder        Local folder to upload
  --secure, --no-secure   secure        Encrypt with TLS (default) or not
  --binary, --ascii       binary        Send files as they are (default), or text files as text
  --passive, --active     passive       Who opens the data connection (default: passive)
  --timeout <seconds>     timeout       Give up on a silent server after this time (30);
                                        the deploy then ends after about three times this
  --allow-invalid-certificate           Accept a certificate that cannot be checked
                          allowInvalidCertificate
                          exclude       List of patterns, added to --exclude

${SHARED_OPTIONS}

Login, in this order
  CODEWRX_FTP_USERNAME and CODEWRX_FTP_PASSWORD, then the login saved for
  this address or a folder above it. With neither you are asked once.

Examples
  codewrx deploy ftp --target "Production" --dry-run
  codewrx deploy ftp --target "Production" --folder ./dist --yes
  codewrx deploy ftp --folder ./dist --address ftp://ftp.example.com/public_html/mygame \\
                     --username me --host https://www.example.com/mygame

${AGENT_RULE}
`;

const TARGETS_USAGE = `
codewrx deploy targets — list the targets in deploy.json

Shows each target's address, folders and whether a login is set. Uploads nothing.

Usage
  codewrx deploy targets [--config <file>] [--json]

Options
  --config <file>   Use this deploy.json
  --json            Print one JSON object
  -h, --help        Show this help

Examples
  codewrx deploy targets
  codewrx deploy targets --config ./deploy.json --json
`;

const LOGIN_USAGE = `
codewrx deploy login — save or replace a login on this computer

You rarely need this: the first deploy asks for the login and saves it. Use it to
replace a key or password, or to save one before a script or an agent deploys.

AWS keys are saved for one bucket, so every bucket can belong to another account.
An FTP login is saved for its address and also works for the folders below it.
Nothing you type is shown, except the FTP user name. The file is
~/.codewrx/deploy-credentials.json, readable only by you. Without a terminal the
values are read from the input, one per line.

Usage
  codewrx deploy login aws                       the bucket of the target in deploy.json
  codewrx deploy login aws --bucket <name>       this bucket
  codewrx deploy login aws --profile <name>      a profile in ~/.aws/credentials
  codewrx deploy login ftp                       the address of the target in deploy.json
  codewrx deploy login ftp --address <address>   this address

Options
  --target <name>       The target to use, when deploy.json has several
  --config <file>       Use this deploy.json
  -h, --help            Show this help

Options for aws
  --bucket <name>       The bucket the keys are for
  --endpoint <url>      Its address, when the storage is not Amazon's
  --profile <name>      Create this profile in ~/.aws/credentials, or replace its keys,
                        for \`codewrx deploy aws --profile\` and other AWS tools. The rest
                        of the file is not changed
  --yes                 Do not ask before the keys of a profile are replaced

Options for ftp
  --address <address>   ftp://server[:port]/folder the login is for
  --username <name>     Login name; asked for when left out

Examples
  codewrx deploy login aws
  codewrx deploy login aws --target "Staging"
  codewrx deploy login aws --profile client-b
  codewrx deploy login ftp --address ftp://ftp.example.com --username me
`;

const LOGOUT_USAGE = `
codewrx deploy logout — remove a saved login

Usage
  codewrx deploy logout aws                       the bucket of the target in deploy.json
  codewrx deploy logout aws --bucket <name>       this bucket
  codewrx deploy logout ftp                       the address of the target in deploy.json
  codewrx deploy logout ftp --address <address>   this address
  codewrx deploy logout aws|ftp --all             every saved login of that kind

Options
  --target <name>       The target to use, when deploy.json has several
  --config <file>       Use this deploy.json
  --all                 Remove every saved AWS login, or every saved FTP login
  -h, --help            Show this help

Options for aws
  --bucket <name>       The bucket the keys were saved for
  --endpoint <url>      Its address, when the storage is not Amazon's

Options for ftp
  --address <address>   ftp://server[:port]/folder the login was saved for

Examples
  codewrx deploy logout aws
  codewrx deploy logout ftp --address ftp://ftp.example.com
`;

const INIT_USAGE = `
codewrx deploy init — write a starter deploy.json

Writes one target for each platform, ready to fill in: to Assets/[Config] inside a
Unity project, else to the current folder. An existing file is never changed.

Usage
  codewrx deploy init

Options
  -h, --help   Show this help

Examples
  codewrx deploy init
`;

const MANIFEST_USAGE = `
codewrx deploy manifest — build or check content-manifest.json without Unity

The manifest lists every file of each scene. A deploy refreshes it by itself; use
this to build one for another tool, or to check one in a script. An app's
bt-shell-manifest.json in the folder is refreshed too.

Usage
  codewrx deploy manifest --folder <folder> [--check] [--rehash] [--json]

Options
  --folder <folder>   The folder with the scenes, or the export around it
  --check             Change nothing; exit 1 when the manifest is missing or out of date
  --rehash            Read every file again instead of trusting its date (--check always does)
  --json              Print one JSON object
  -h, --help          Show this help

Examples
  codewrx deploy manifest --folder ./export/scenes
  codewrx deploy manifest --folder ./export/scenes --check
`;

const INVALIDATE_USAGE = `
codewrx deploy invalidate — make CloudFront fetch every file again

A deploy does this by itself after an upload. Use it when that step failed.

Usage
  codewrx deploy invalidate [aws] --target <name>
  codewrx deploy invalidate [aws] --cloudfront <id>

Options
  --target <name>     Take the distribution ID from this AWS target
  --cloudfront <id>   The distribution ID
  --config <file>     Use this deploy.json
  --bucket <name>     Use the login saved for this bucket; the target's own by default
  --profile <name>    Use the keys of this profile in ~/.aws/credentials instead
  --dry-run           Show what would be invalidated; send nothing
  --yes               Do not ask "Invalidate now?" (needed in scripts)
  --json              Print one JSON object
  -h, --help          Show this help

Examples
  codewrx deploy invalidate --target "Production"
  codewrx deploy invalidate --cloudfront E1234567890 --yes

${AGENT_RULE}
`;

/** The help text of each command. */
const USAGE_BY_COMMAND = {
  aws: AWS_USAGE,
  ftp: FTP_USAGE,
  targets: TARGETS_USAGE,
  login: LOGIN_USAGE,
  logout: LOGOUT_USAGE,
  init: INIT_USAGE,
  manifest: MANIFEST_USAGE,
  invalidate: INVALIDATE_USAGE,
};

/**
 * Returns the help text.
 * @param {string|null} command - A `codewrx deploy` command; null for the overview.
 * @returns {string}
 */
function usageFor(command) {
  return command === null ? OVERVIEW : USAGE_BY_COMMAND[command];
}

module.exports = { usageFor };
