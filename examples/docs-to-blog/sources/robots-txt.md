# How robots.txt works

A robots.txt file tells crawlers which parts of a site they may fetch. It lives at the root of a host, for example `https://example.com/robots.txt`, and applies only to that host and protocol. The format is standardised in [RFC 9309](https://www.rfc-editor.org/rfc/rfc9309).

## Groups and user agents

The file is made of groups. Each group starts with one or more `User-agent` lines, followed by the rules for those crawlers. A crawler uses the group whose user agent matches its own product token, compared without regard to case. If no group names the crawler, it uses the group for `*`. If several groups match the same crawler, their rules are combined.

## Allow and Disallow

Rules are `Allow` and `Disallow` lines with a path. A rule matches a URL when the URL's path starts with the rule's path. Two special characters are supported:

- `*` matches any sequence of characters.
- `$` at the end of a rule means the path must end there.

When several rules match, the most specific one wins: the rule with the longest path. If an `Allow` and a `Disallow` rule are equally specific, the `Allow` rule should be used. A URL that no rule matches may be crawled.

## When robots.txt cannot be fetched

If the server answers robots.txt with a status in the 400–499 range, the crawler may access any page on the site, because the file is treated as unavailable. If the server answers with a 500–599 status, or the request fails because the server cannot be reached, the crawler must assume a complete disallow and fetch nothing. Crawlers may cache robots.txt, but the standard says they should not use a cached version for more than 24 hours unless the file is unreachable.

## What robots.txt is not

Robots.txt is not a security mechanism. It asks well-behaved crawlers not to fetch certain paths, but it does not stop anyone from requesting them, and listing a path in the file makes that path public. Content that must stay private needs access control.

## Crawl-delay

Some crawlers also read a `Crawl-delay` line, which asks for a number of seconds between requests. It is not part of RFC 9309, so support varies between crawlers.
