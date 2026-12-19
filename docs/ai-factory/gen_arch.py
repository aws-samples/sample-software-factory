"""Generate the AI-Factory AWS architecture diagram as one self-contained SVG.

Icons: official AWS Architecture Icons, via the npm package aws-icons@3.3.0
(inlined as nested <svg>; they carry no ids, so no collisions).
"""
import re
import sys
from pathlib import Path
from xml.sax.saxutils import escape

ICONS = Path(sys.argv[1])
OUT = Path(sys.argv[2])

W, H = 1720, 1130
parts: list[str] = []
MARK = {"#232F3E": "arrowDark", "#8C4FFF": "arrowVpc", "#3F6B00": "arrowObs"}


def icon(rel: str, x: float, y: float, size: float) -> str:
    raw = (ICONS / rel).read_text()
    raw = re.sub(r"<title>.*?</title>", "", raw)
    return raw.replace("<svg ", f'<svg x="{x}" y="{y}" width="{size}" height="{size}" ', 1)


def text(x, y, s, size=13, weight="normal", anchor="middle", fill="#232F3E", italic=False):
    style = ' font-style="italic"' if italic else ""
    parts.append(
        f'<text x="{x}" y="{y}" font-size="{size}" font-weight="{weight}" '
        f'text-anchor="{anchor}" fill="{fill}"{style}>{escape(s)}</text>'
    )


def node(rel, cx, cy, label, sub=None, size=56):
    parts.append(icon(rel, cx - size / 2, cy - size / 2, size))
    y = cy + size / 2 + 17
    for i, line in enumerate(label.split("\n")):
        text(cx, y + i * 15, line, 13, "bold")
    if sub:
        y += 15 * len(label.split("\n"))
        for i, line in enumerate(sub.split("\n")):
            text(cx, y + i * 14, line, 11.5, fill="#545B64")


def group(x, y, w, h, title, stroke, logo=None, dash=None, fill="none", title_fill=None):
    d = f' stroke-dasharray="{dash}"' if dash else ""
    parts.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" fill="{fill}" stroke="{stroke}" stroke-width="1.6"{d}/>')
    tx = x + 10
    if logo:
        parts.append(icon(logo, x, y, 32))
        tx = x + 40
    text(tx, y + 21, title, 14, "bold", "start", title_fill or stroke)


def arrow(points, label=None, lx=None, ly=None, color="#232F3E", dash=None, both=False, anchor="middle"):
    d = f' stroke-dasharray="{dash}"' if dash else ""
    pts = " ".join(f"{x},{y}" for x, y in points)
    mid = MARK[color]
    start = f' marker-start="url(#{mid})"' if both else ""
    parts.append(
        f'<polyline points="{pts}" fill="none" stroke="{color}" stroke-width="1.6"{d}'
        f' marker-end="url(#{mid})"{start}/>'
    )
    if label:
        for i, line in enumerate(label.split("\n")):
            text(lx, ly + i * 14, line, 11.5, anchor=anchor, fill=color)


def badge(x, y, n):
    parts.append(f'<circle cx="{x}" cy="{y}" r="11" fill="#FF9900"/>')
    text(x, y + 4.5, str(n), 12, "bold", fill="#FFFFFF")


# ---------- title ----------
text(30, 42, "AI-Factory: software factory on AWS", 24, "bold", "start")
text(30, 66, "Tickets in, verified changes out. Based on aws-samples/sample-software-factory. Region: us-west-2.",
     13.5, anchor="start", fill="#545B64")

# ---------- GitHub (external) ----------
group(30, 90, 250, 800, "GitHub (ticket tracker + git host)", "#545B64", dash="6 4", fill="#FAFAFA")
node("resource/Users.svg", 155, 175, "Team", "file tickets, review PRs")
node("resource/GitRepository.svg", 155, 345, "Issues", "label: ready-for-agent")
node("resource/GitRepository.svg", 155, 515, "Target repo", "branches agent/<n>, PRs,\nmain + branch protection")
node("resource/Client.svg", 155, 720, "GitHub Actions", "independent-check\n(ADR-0019)")
text(155, 835, "GitHub App: short-lived,", 11.5, fill="#545B64")
text(155, 849, "per-repo tokens. Agents", 11.5, fill="#545B64")
text(155, 863, "never hold a credential.", 11.5, fill="#545B64")
arrow([(155, 258), (155, 305)], "files", 165, 285, anchor="start")
arrow([(155, 655), (155, 605)], "check run on", 165, 625, anchor="start")
text(165, 639, "exact SHA", 11.5, anchor="start")

# ---------- AWS Cloud / Region ----------
group(320, 90, 1370, 800, "AWS Cloud", "#232F3E", logo="architecture-group/AWSCloudlogo.svg")
group(340, 135, 1330, 735, "Region us-west-2", "#00A4A6", logo="architecture-group/Region.svg", dash="6 4")

# Orchestrator
group(360, 180, 560, 420, "Orchestrator", "#E7157B", dash="5 4")
node("resource/AmazonEventBridgeScheduler.svg", 440, 265, "EventBridge\nScheduler", "poll + sweep timers")
node("architecture-service/AWSLambda.svg", 640, 265, "Core Lambda", "domain core, merge lane,\nGitHub write budget 450/h")
node("architecture-service/AmazonDynamoDB.svg", 840, 265, "DynamoDB ledger", "claims, slots, queues,\npoll cursor")
node("architecture-service/AWSSecretsManager.svg", 440, 470, "Secrets Manager", "GitHub App key\n(core Lambda only)")
node("architecture-service/AWSStepFunctions.svg", 640, 470, "Step Functions", "one execution per Run,\nretries, durable record")
node("architecture-service/AmazonSimpleStorageService.svg", 840, 470, "S3 run artifacts", "git bundles in/out\n(presigned URLs)")

# Runner VPC
group(960, 180, 520, 420, "Runner egress VPC", "#8C4FFF", logo="architecture-group/VirtualprivatecloudVPC.svg")
node("architecture-service/AWSLambda.svg", 1045, 265, "Runner Lambda", "drives the MicroVM\nthrough agentd")
node("architecture-service/AWSLambda.svg", 1225, 265, "Lambda MicroVM", "per-repo snapshot, ~3 s start\nClaude Code (implement /\nreview / rework) + Verify")
node("resource/AmazonVPCEndpoints.svg", 1400, 265, "VPC endpoint", "Bedrock runtime")
node("architecture-service/AWSIdentityandAccessManagement.svg", 1045, 480, "IAM role per Task", "may invoke only its own\ninference profile")
node("resource/AmazonRoute53ResolverDNSFirewall.svg", 1225, 480, "Route 53 DNS Firewall", "allow-list: npm, Bedrock,\nfactory bucket")
node("resource/AWSNetworkFirewallEndpoints.svg", 1400, 480, "Network Firewall", "npm registry only,\nblocks direct-IP")

# Bedrock + internet
node("architecture-service/AmazonBedrock.svg", 1580, 265, "Amazon Bedrock", "Claude models,\ninference profile\nper Task + spend alarm")
node("resource/Internet.svg", 1580, 480, "Internet", "npm registry")

# Observability
group(360, 640, 1290, 210, "Observability", "#7AA116", dash="5 4", title_fill="#3F6B00")
node("resource/AmazonCloudWatchLogs.svg", 480, 730, "CloudWatch Logs", "structured logs,\nLogs Insights")
node("resource/AmazonCloudWatchAlarm.svg", 760, 730, "CloudWatch alarms", "stalled intake, stranded\nRuns, Bedrock spend/h")
node("architecture-service/AmazonSimpleNotificationService.svg", 1040, 730, "SNS alarm topic")
node("resource/Email.svg", 1320, 730, "On-call owner", "email / chat,\nrunbook")

# ---------- arrows ----------
# 1 scheduler -> core
arrow([(470, 265), (608, 265)], "wake", 540, 257)
badge(540, 285, 1)
# 2 core <-> GitHub issues (poll)
arrow([(612, 237), (612, 210), (300, 210), (300, 330), (190, 330)], None, both=True)
text(195, 322, "poll (cursor)", 11.5, anchor="start")
badge(300, 270, 2)
# 3 core -> ddb claim
arrow([(670, 265), (808, 265)], "conditional\nwrite: claim", 740, 245)
badge(740, 222, 3)
# 4 core -> secrets
arrow([(440, 436), (440, 375), (612, 375), (612, 345)], "read App key", 520, 368)
# 5 core -> SFN
arrow([(655, 345), (655, 436)], "start Run", 662, 395, anchor="start")
badge(733, 391, 4)
# 6 SFN -> runner lambda
arrow([(672, 470), (720, 470), (720, 585), (970, 585), (970, 265), (1013, 265)], "drive Run", 845, 577)
badge(905, 585, 5)
# 7 runner lambda -> microvm
arrow([(1077, 265), (1193, 265)], "agentd", 1135, 257)
# 8 microvm -> S3 bundles
arrow([(1170, 362), (1170, 400), (930, 400), (930, 470), (872, 470)], "bundle in/out (presigned)", 1050, 392, both=True)
# 9 microvm -> endpoint -> bedrock
arrow([(1257, 255), (1368, 255)], "invoke", 1312, 247)
badge(1312, 224, 6)
arrow([(1432, 265), (1548, 265)], "", None, None)
# 10 microvm egress -> dns fw / net fw -> internet
arrow([(1240, 362), (1240, 448)], "", None, None, color="#8C4FFF", dash="4 3")
arrow([(1257, 480), (1368, 480)], "", None, None, color="#8C4FFF", dash="4 3")
arrow([(1432, 480), (1548, 480)], "npm only", 1490, 472, color="#8C4FFF", dash="4 3")
# 11 core -> GitHub repo (writes)
arrow([(640, 237), (640, 222), (288, 222), (288, 500), (190, 500)], "", None, None)
text(195, 478, "PRs, merge lane", 11.5, anchor="start")
text(195, 492, "(fast-forward)", 11.5, anchor="start")
text(195, 516, "paced <=450/h", 11.5, anchor="start")
badge(288, 420, 7)
# 12 logs / alarms
arrow([(640, 600), (640, 690), (512, 690), (512, 715)], "", None, None, color="#3F6B00", dash="4 3")
text(650, 625, "logs + metrics from all components", 11.5, anchor="start", fill="#3F6B00")
arrow([(512, 730), (728, 730)], "", None, None, color="#3F6B00")
arrow([(792, 730), (1008, 730)], "", None, None, color="#3F6B00")
arrow([(1072, 730), (1288, 730)], "notify", 1180, 722, color="#3F6B00")

# ---------- ticket lifecycle ----------
text(30, 925, "One ticket's path", 16, "bold", "start")
steps = ["Filed", "Claimed\n(DynamoDB)", "Implement\n(agent Run)", "Verify\n(repo checks)", "Review\n(agent Run)",
         "Rework\n(if needed)", "Merge lane\n(retest on new main)", "Merged to main"]
x0, y0, cw, ch = 30, 945, 200, 62
for i, s in enumerate(steps):
    x = x0 + i * (cw + 10)
    fill = "#232F3E" if i in (0, len(steps) - 1) else ("#FF9900" if "agent" in s else "#E9EBED")
    tc = "#FFFFFF" if fill == "#232F3E" else "#232F3E"
    tip = 18
    pts = [(x, y0), (x + cw - tip, y0), (x + cw, y0 + ch / 2), (x + cw - tip, y0 + ch), (x, y0 + ch)]
    if i:
        pts.append((x + tip, y0 + ch / 2))
    parts.append(f'<polygon points="{" ".join(f"{a},{b}" for a, b in pts)}" fill="{fill}"/>')
    lines = s.split("\n")
    for j, line in enumerate(lines):
        text(x + cw / 2 + 4, y0 + ch / 2 + 5 - (len(lines) - 1) * 8 + j * 16, line, 13,
             "bold" if j == 0 else "normal", fill=tc)
text(30, 1040, "Every step is idempotent; a sweep finishes any half-done Run. A failed Run is retried, then escalated "
     "(ready-for-human). Autonomous merge needs a passing independent check on the exact commit (ADR-0019); "
     "until then humans merge.", 12.5, anchor="start", fill="#545B64")
text(30, 1060, "Pilot defaults: max 10 concurrent Runs, 450 GitHub writes/h per App. Idle cost about $645/month "
     "(mostly Network Firewall endpoints).", 12.5, anchor="start", fill="#545B64")
text(30, 1100, "Icons: AWS Architecture Icons (official set, via npm aws-icons@3.3.0). Numbers 1-7 = order of "
     "calls for one Run.", 11, anchor="start", fill="#879196", italic=True)

defs = "<defs>" + "".join(
    f'<marker id="{m}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" '
    f'orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="{c}"/></marker>'
    for c, m in MARK.items()) + "</defs>"
svg = (f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}" '
       f'font-family="Amazon Ember, Helvetica Neue, Arial, sans-serif">{defs}'
       f'<rect width="{W}" height="{H}" fill="#FFFFFF"/>' + "\n".join(parts) + "</svg>")
OUT.write_text(svg)
print(f"wrote {OUT} ({len(svg)} bytes)")
