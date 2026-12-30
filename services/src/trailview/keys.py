"""DynamoDB key layout for the single trailview table.

| Item        | pk                 | sk                        |
|-------------|--------------------|---------------------------|
| Event       | USER#<user>        | <eventTime>#<eventId>     |
| User index  | USERS              | <user>                    |
| User alias  | UID#<idc user id>  | USER                      |
| Accounts    | META               | ACCOUNTS                  |

<user> is the lower-cased Identity Center user name (the role session name),
``id:<userId>`` when that name could not be resolved, ``iam:<account>:<name>`` for IAM
users, or ``root:<account>`` for the root user.
"""

USERS_PK = "USERS"
META_PK = "META"
ACCOUNTS_SK = "ACCOUNTS"
ALIAS_SK = "USER"


def user_key(username: str) -> str:
    return username.strip().lower()


def event_pk(user: str) -> str:
    return f"USER#{user}"


def event_sk(event_time: str, event_id: str) -> str:
    return f"{event_time}#{event_id}"


def alias_pk(user_id: str) -> str:
    return f"UID#{user_id}"


def local_display_name(user: str) -> str | None:
    """Display name for IAM and root users, which have no Identity Center profile."""
    kind, _, rest = user.partition(":")
    if kind == "iam" and ":" in rest:
        acct, _, name = rest.partition(":")
        return f"{name} (IAM user, {acct})"
    if kind == "root":
        return f"root user ({rest})"
    return None
