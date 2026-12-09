# Agent Runs' egress goes through AWS Network Firewall with resolved-IP validation, and Bedrock through an interface endpoint

Before any agent Run, the #3 security review (finding 8) and its decision require Runner egress to go through AWS Network Firewall with TLS SNI domain filtering, or through an egress proxy, with default deny, so that a direct-IP connection to a host off the allow-list is blocked. DNS Firewall alone doesn't do this: the spike (#2) reached the internet with `dig @8.8.8.8` and direct-IP HTTPS.

We chose a **routed Network Firewall** in the Runner egress VPC, between the Runner subnets and the NAT gateway, configured as follows:

- **Default deny.** The stateful engine runs in strict order. Its default actions are `aws:drop_established` and `aws:alert_established`, so every flow that no rule passes is dropped and logged. TLS session holding is off: Network Firewall allows it only together with a TLS inspection configuration (the first deploy failed with exactly that error), and the factory never decrypts traffic. The engine judges a flow on its first data packet, the ClientHello that carries the SNI, so a flow no rule passes is dropped before any payload leaves. Only the TCP handshake to the destination gets out.
- **One pass rule.** A domain allow-list that holds only `registry.npmjs.org`. Its target types are `TLS_SNI` and `AWS_ROUTE_53_RESOLVED_DOMAIN`, and in an allow-list a connection must match both. The client's SNI must name an allowed domain, and the destination IP must be one the egress VPC's Route 53 Resolver returned for that domain. Resolved-IP validation is tied to the VPC's existing DNS Firewall rule group.
- **Direct-IP connections are blocked.** A connection to a bare IP carries no allowed SNI. A connection that claims an allowed SNI but goes to another IP fails the resolved-domain check. Plain TCP on 443 matches no rule. All three fall to the default drop, and Network Firewall writes each one to its alert log.
- **Policy-level resolved-IP validation is set to `ALERT`, not `DROP`.** The allow-list and the default action already drop. Keeping every block as a stateful drop means it reaches the alert log, which the alarm reads. AWS doesn't say whether the policy-level `DROP` writes to the alert log.
- **Blocked connections alarm.** A metric filter on the alert log (`$.event.alert.action = "blocked"`) feeds the blocked-egress alarm from #14. That alarm now sums DNS Firewall's blocked queries and Network Firewall's blocked connections.
- **Bedrock never crosses the firewall.** A `bedrock-runtime` interface endpoint with private DNS sits in the Runner subnets. Only the Runner's security group may reach it, on 443. Its endpoint policy allows only `InvokeModel*`, and only by the agent Tasks' execution roles (Verify's role is not among them). S3 already used a gateway endpoint that admits only Run artifacts. So the internet allow-list holds only what agents fetch from the internet, which is npm.
- **DNS Firewall stays.** It still answers NXDOMAIN for everything off its list (npm, the Bedrock runtime name, the artifact bucket), and resolved-IP validation needs it.

Routing works like this. The Runner subnets have no route of their own to the NAT gateway. Each one's default route goes to the firewall endpoint in its own Availability Zone, and each firewall subnet routes to the NAT gateway. The NAT gateway's subnets send each Runner subnet's CIDR back through that subnet's firewall, so both directions pass through the same one.

There is one firewall per Runner zone, each with one endpoint, all sharing one policy and one alert-log group. The firewalls must be zone-aligned. Resolved-IP validation is recorded and checked per Availability Zone, and a connection that crosses zones to reach a firewall endpoint fails it as unresolved. A firewall with only one endpoint is also what keeps its endpoint ID unambiguous in CloudFormation: `EndpointIds` lists a firewall's endpoints in no particular order. The NAT gateway is still single, as in #12, so an outage in its zone still stops egress.

## Decisions after the first review (2026-12-03)

- **Agents stay invoke-only.** Execution roles get no `bedrock:GetInferenceProfile` or `bedrock:ListInferenceProfiles`, and the egress VPC gets no endpoint for the Bedrock control plane (`bedrock.<region>.amazonaws.com`), whose name DNS Firewall doesn't resolve. Claude Code's docs say it uses `GetInferenceProfile` to learn which model an application inference profile points to, and so which request format to send. Without it, Claude Code may send one request in the wrong format, then retry once in the other. We accept that extra request in exchange for a smaller role and a shorter allow-list.
- **Resolved-IP validation stays at `ALERT`, and the firewall's delete and change protection stay off, until after the first deploy** (decided below, under "Decisions after the first deploy"). Both will be revisited once the alert logs confirm that drops are recorded: a blocked bare-IP connection and a forged-SNI connection each appear as `"action": "blocked"`, and reach the blocked-egress alarm. Then we decide whether the policy-level check should also `DROP`, and whether to turn on `DeleteProtection`, `FirewallPolicyChangeProtection` and `SubnetChangeProtection`.

## Decisions after the first deploy (2026-12-03)

The real-MicroVM contract ran against the deployed stack. A bare-IP connection (`1.1.1.1:443`) and a forged-SNI connection (`registry.npmjs.org` sent to `1.0.0.1`) were both dropped, and each appeared in the alert log as `"action": "blocked"`, the forged one with `route53_resolved_ip: false`. The blocked-egress alarm fired. `DnsAzUnavailableFlows` was 0 in both zones. Plain HTTP and DNS to an outside resolver never reach the firewall: the Runner's security group allows only TCP 443 out, plus DNS to the VPC's resolver.

- **Resolved-IP validation stays at `ALERT`.** The allow-list's resolved-domain target and the default drop already block both cases, and those blocks are logged and alarmed. A policy-level `DROP` would mainly guard a future pass rule that leaves out the resolved-domain target, and code review covers that. In exchange we keep blocks that are known to reach the log.
- **`DeleteProtection` and `SubnetChangeProtection` are on, `FirewallPolicyChangeProtection` is off.** The firewalls and their subnets rarely change, so deleting or moving one now takes a deploy that first turns protection off. That includes tearing down the stack. Allow-list edits stay a single reviewed deploy.

## Why not an egress proxy

An explicit forward proxy, such as Squid on Fargate behind an internal NLB, also defeats direct-IP and forged-SNI connections. The proxy resolves names itself, and the security group would allow the Runner to reach only the proxy. It is also cheaper per hour. But we would operate it: patching, scaling, health, and keeping every tool in the VM proxy-aware (`HTTPS_PROXY` for npm, Claude Code, curl, and whatever the agent runs). A routed firewall needs nothing from the guest, so a tool that ignores proxy settings is filtered too. Network Firewall's resolved-IP validation (November 2026) closes the forged-SNI gap that used to be the main argument for a proxy. Network Firewall's new NAT/Proxy firewall mode would be the managed version of a proxy. We'd revisit it if the factory needs URL-level rules.

## Consequences

- Each egress VPC pays for two Network Firewall endpoints, one per Runner zone (about $0.395 an hour each plus $0.065 per GB processed, in us-west-2 at the time of writing, not verified). That is on top of the NAT gateway and a Bedrock interface endpoint in two zones.
- CNAMEs. The AWS docs don't say whether a resolution through a CNAME chain counts for the name that was queried or for the chain's final name. If it counts only for the final name, an allowed name that answers with a CNAME fails the `AWS_ROUTE_53_RESOLVED_DOMAIN` match and is dropped (fail closed, with an alert naming it). `registry.npmjs.org` answers with A records as far as we know. If a name on the internet allow-list ever fails this way, there are two fixes. One is to add the chain's final names to the allow-list. The other is to drop the rule-level target, keeping `TLS_SNI`, and set the policy-level check to `DROP`. Since DNS Firewall answers only for allowed names and their CNAME chains, "resolved for some domain in this VPC" then means nearly the same thing.
- Adding a domain to the internet allow-list (`RUNNER_INTERNET_ALLOW_LIST`) is a reviewed change to this repo. It must also go on the DNS Firewall allow-list (`RUNNER_ALLOWED_DOMAINS`), or the name won't resolve and the resolved-domain check can never match.
- Resolved-IP validation isn't available in every Availability Zone. Where it isn't, resolved-domain rules drop what they inspect, so npm breaks and the Runner fails closed. After the first deploy, check the firewall's `DnsAzUnavailableFlows` metric.
- Snapshot image builds still use Lambda's default egress, outside the firewall (an accepted residual risk from #12).
- Network Firewall applies to every Run through the Runner subnets, Verify's included.

## Considered Options

- **DNS Firewall only (#12):** bypassed by direct-IP connections. Accepted only while no agent ran.
- **Network Firewall with TLS SNI alone:** blocks bare-IP HTTPS, but a client can send an allowed SNI to any IP.
- **Network Firewall with TLS inspection:** decrypts and re-encrypts, so the Runner would need to trust a private CA. More moving parts than resolved-IP validation, for no extra protection here.
- **An egress proxy:** see above.
