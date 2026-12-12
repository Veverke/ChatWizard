# ChatWizard Evolution Roadmap

## Context

This document captures the brainstorming discussion around a possible evolution of ChatWizard from a chat-centric productivity tool into an observability and intelligence layer for AI agents.

The discussion started from a practical problem:

> GitHub Copilot can spawn multiple agents/subtasks, but does not provide a clear unified progress view of all running agents.

The conversation explored whether this gap could be addressed by ChatWizard, and eventually expanded into a broader product vision.

---

# Starting Point: Unified Agent Progress

## Problem

Modern AI coding systems increasingly:

- Decompose work into multiple agents
- Execute tasks in parallel
- Invoke tools autonomously
- Perform long-running operations

Today, users often cannot easily answer:

- How many agents are running?
- What is each agent doing?
- Which agents completed?
- Which agent is blocking progress?
- Is the system still making progress?

## Initial Proposal

Add an Agents Dashboard / Agents Control Plane to ChatWizard.

Example:

```
Overall Progress: 67%

✓ Backend Agent
✓ Frontend Agent
⟳ Test Agent
⏸ Security Agent
✗ Documentation Agent
```

Benefits:

- Reduces uncertainty
- Increases trust
- Makes long-running agent execution easier to follow

---

# Competitive Landscape

The discussion identified several adjacent products:

## Closest Products

1. VS Code Agent Sessions
2. Roo Code
3. Cline
4. agentop
5. OpenAI Codex Agents
6. Claude Agents
7. AgentOps
8. LangSmith
9. Helicone
10. OpenTelemetry-based Agent Monitoring

## Key Observation

Most tools focus on:

- Running agents
- Orchestrating agents
- Executing tasks

Very few focus on:

- Observability
- Transparency
- Explainability
- Agent understanding

This suggests an opportunity for ChatWizard.

---

# Beyond Progress Bars

A progress bar alone is useful but insufficient.

Users quickly ask:

> What are the agents actually doing?

Several high-value capabilities emerged.

---

# High Value Features

## 1. Unified Progress View

Visual aggregation of all active agents.

Value:

- Immediate clarity
- Reduced anxiety
- Better perception of responsiveness

---

## 2. Agent Activity Feed

Example:

```
14:02 Backend Agent reading telemetry.ts
14:03 Backend Agent analyzing services
14:05 Test Agent generating tests
```

Value:

- Transparency
- Trust
- Better debugging

---

## 3. Agent Dependency Tree

Example:

```
Feature X
├─ Backend
├─ Frontend
├─ Tests
└─ Documentation
```

Value:

- Understand work decomposition
- Understand overall execution flow

---

## 4. Stuck Agent Detection

Example:

```
No actions for 17 minutes
```

State classification:

- Running
- Waiting
- Blocked
- Stuck
- Failed

Value:

- Immediate operational usefulness

---

## 5. Context Visibility

Example:

```
Files in context
- telemetry.ts
- config.ts

Missing
- dashboard.ts
```

Value:

- Explains bad agent behavior
- Helps identify context gaps

---

## 6. Cost & Token Tracking

Example:

```
Backend Agent: $0.11
Frontend Agent: $0.08
```

Value:

- Enterprise visibility
- Resource accountability

---

## 7. Context Waste Detection

Example:

```
88K tokens loaded
74% appears irrelevant
```

Value:

- Better performance
- Lower cost
- More accurate results

---

## 8. Agent Collision Detection

Example:

```
Security Agent editing auth.ts
Backend Agent editing auth.ts
```

Value:

- Prevent conflicts
- Better coordination

---

## 9. Human Escalation Queue

Example:

```
3 agents require input
```

Value:

- Centralized approvals
- Reduced interruption fatigue

---

## 10. Agent Replay

Example:

```
Read file
Generate plan
Edit code
Run tests
Fix tests
```

Value:

- Auditability
- Learning
- Troubleshooting

---

# Strategic Realization

A major insight emerged during the discussion.

ChatWizard should probably not become another agent runner.

Competing directly with:

- GitHub Copilot
- Claude Code
- Roo Code
- Cline
- Codex

would be difficult.

Those vendors control the execution layer.

---

# Why ChatWizard Succeeds Today

ChatWizard does not exist because users lack a chat interface.

Instead, ChatWizard helps users:

- Understand chats
- Search chats
- Organize chats
- Recover information from chats
- Extract value from chats

ChatWizard acts as a meta-layer.

Conceptually:

```
Copilot
  ↓
Chat
  ↓
ChatWizard
```

ChatWizard enhances understanding rather than execution.

---

# The Core Insight

The same pattern can be applied to agents.

Not:

```
Agent Runner
```

Instead:

```
Agent Understanding Layer
```

or

```
Agent Intelligence Layer
```

---

# ChatWizard v2 Vision

## Current Role

Today:

```
Conversation Intelligence
```

Entities:

- Chats
- Messages
- Prompts
- Conversations

---

## Future Role

Tomorrow:

```
Agent Intelligence
```

Entities:

- Agents
- Tasks
- Goals
- Context
- Decisions
- Files
- Outcomes

---

# From Chat State to Execution State

Current focus:

```
Conversation State
```

Future focus:

```
Execution State
```

This represents a significantly larger opportunity.

---

# Long-Term Positioning

Not:

```
Chat Enhancement Tool
```

Not:

```
Agent Runner
```

Potential positioning:

> ChatWizard: Work Intelligence for AI-Assisted Development

Where ChatWizard helps users understand:

- Work
- Goals
- Context
- Execution
- Decisions
- Outcomes

regardless of the underlying agent provider.

---

# Product Evolution Roadmap

## Phase 1
### Agent Observability

Features:

- Unified progress view
- Activity feed
- Agent tree
- Status monitoring
- Stuck detection

Goal:

Create visibility.

---

## Phase 2
### Agent Intelligence

Features:

- Context visibility
- Context waste detection
- Missing context detection
- Collision detection

Goal:

Explain behavior.

---

## Phase 3
### Work Intelligence

Features:

- Explain decisions
- Bottleneck analysis
- Agent replay
- Execution summaries
- Timeline analysis

Goal:

Explain outcomes.

---

## Phase 4
### Cross-Agent Platform

Support:

- GitHub Copilot
- Claude Code
- Roo Code
- Cline
- Gemini Code Assist
- Future agent systems

Goal:

Provider-agnostic observability.

---

# Most Important Conclusion

The strongest idea raised in this discussion was not the progress bar itself.

It was the realization that ChatWizard has always been a "wizard around AI-assisted chats" rather than a chat tool.

The natural evolution may therefore be:

```
ChatWizard v1
= Intelligence around chats
```

becoming

```
ChatWizard v2
= Intelligence around agents
```

with an emphasis on:

- Observability
- Transparency
- Explainability
- Context intelligence
- Work intelligence

rather than becoming yet another agent execution framework.


[My Prompt]: I would start with:
a panel/a dashboard showing all agents running.
Say there are 27 agents running, the dashboard will display a grid of 27 cells, each displaying metadata about the agent running and a health panel about it:
1. elapsed time since started
2. is working / is stuck/hanging / is waiting for user input / etc
3. agent's goal
4. percent of work done in achieving that goal
5. token consumption
<br>
the panel should display these pieces of data in graphs/visually. The entire purpose of the dashboard is to give an immediate feedback/overview of the situation - so instead of texts, prefer graphs/visualizations
<br>
caveat: obviously if there are many agents, breaking dashboard into a grid of N cells, the more cells the less each cell will be easily "inspectable" (too small) (dashboard should be scrollable by the way)
to tackle that, dashboard must be filterable (drop down list?): 
- filter by chat session title - dashboard shows agents spawned only from that specific chat
- filter by date + time - shows agents spawned only starting at that time
- filter by model - shows agents running using that model
- filter by goal - shows agents working on that specific goal
<br>
That is what I would start with

[Copilot answer]: 
I think that's actually a very strong MVP because it stays true to what ChatWizard already does:

It does not execute the work. It helps the user understand the work.

That distinction is important.

What I like about it
Most "agent dashboards" immediately drift into:

orchestration
spawning agents
managing agents
configuring agents
You are instead proposing:



Observe
Monitor
Inspect
Understand
 
which is much more aligned with ChatWizard's DNA.

Dashboard Layout
My first thought is that the dashboard should look much closer to:

Kubernetes Dashboard
Azure Application Insights
Grafana
GitHub Actions Runs
than to a chat UI.

Something like:



---------------------------------------------------------
 Active Agents: 27
 
 Running 18 | Waiting 4 | Stuck 2 | Failed 1 | Complete 2
 
 [Filters]
---------------------------------------------------------
 
┌─────────┐ ┌─────────┐ ┌─────────┐
│ Agent 1 │ │ Agent 2 │ │ Agent 3 │
└─────────┘ └─────────┘ └─────────┘
 
┌─────────┐ ┌─────────┐ ┌─────────┐
│ Agent 4 │ │ Agent 5 │ │ Agent 6 │
└─────────┘ └─────────┘ └─────────┘
Scrollable.

Exactly as you described.

Most Important Question
If a card becomes tiny, what information survives?

I would not display all fields equally.

Use visual hierarchy.

A card should answer:



1. Is it alive?
2. Is it progressing?
3. Is it expensive?
within 1 second.

Everything else is secondary.

Proposed Agent Card
Instead of text-heavy:



Agent: Backend Refactoring
Status: Running
Elapsed: 12m
Goal: ...
Tokens: 54K
I'd make it mostly visual:



┌──────────────────┐
│ 🟢              │
│                  │
│      72%         │
│    progress      │
│                  │
│ ███████░░░░      │
│                  │
│ 12m    54K       │
└──────────────────┘
Tiny.

Readable.

Scalable.

Visual Status Indicator
This one is critical.

Instead of text:



Running
Waiting
Stuck
use colors + icons.



🟢 Running
 
🟡 Waiting Input
 
🔵 Planning
 
🟣 Reviewing
 
🔴 Failed
 
⚫ Stuck
The user should be able to scan 100 agents instantly.

Work Progress
Your idea:

percent of work completed

is arguably the hardest field in the entire dashboard.

The challenge:

Most current agent systems don't expose:



72% complete
They expose:



thinking...
working...
So ChatWizard may need its own heuristics.

Possible approaches:

Approach A
Use native agent progress if available.

Best case.

Approach B
Infer progress.

Example:



Goal:
Implement feature
 
Plan:
1. Analyze
2. Modify code
3. Test
4. Document
Current stage:



Testing
Estimate:



75%
Not perfect.

But useful.

Token Visualization
I would absolutely avoid showing:



54387 tokens
inside the card.

Instead:



Context Meter
 
▇▇▇▇▇▇▇░░
or



54K
small badge.

Then color thresholds:



Green < 25K
 
Yellow 25K-100K
 
Red > 100K
Immediately visible.

Elapsed Time
This can also be visual.

Example:



⏱ 12m
Simple badge.

Agent Goal
This is where I would compromise.

You suggested:

show goal

I agree.

But cards become small.

I'd show:



Refactor backend...
 
truncated.

Hover:



Full Goal
or click to expand agent details.

Dashboard Filters
Your proposed filters are good.

I would slightly reorder them.

Session
Most important.



All Sessions
▼
Equivalent to namespace in Kubernetes.

Status
I'd add this.

More useful than many other filters.



All
Running
Waiting
Stuck
Failed
Done
Users frequently want:

show me only problematic agents

Model
Good.



GPT-5
Claude Sonnet
Claude Opus
Gemini
o3
Goal
Search box.



Contains:
authentication
tests
telemetry
Time Range
Rather than exact timestamp.



Last Hour
 
Last 24 Hours
 
Last Week
 
Custom
Much more usable.

One Insight I Had Reading This
The dashboard will eventually need aggregation views.

Because if there are:



5 agents
cards are great.

If there are:



250 agents
cards become meaningless.

So I'd start thinking early about:

Level 1
Agent Cards

Level 2
Agent Groups



Feature X
  15 agents
 
Feature Y
  8 agents
 
Bug Fixes
  42 agents
Level 3
Portfolio View



Running: 134
 
Waiting: 22
 
Failed: 7
 
Success Rate: 94%
The strongest part of the proposal
Interestingly, for me it isn't the progress bar.

It's this:

A visual control plane where I can immediately understand the current state of dozens of simultaneously running AI agents.

That's a very different value proposition from "agent chat history" or "agent orchestration".

It is much closer to:

"Grafana for AI coding agents"

and that feels like a natural extension of what ChatWizard already does for chats today.


--------- Addition --------------

the dashboard grid and agent cells... show only WORKING agents/agents alive ?
agents that completed their work are out of scope ?
keeping track of completed agent work... would add value ?
Yes, tracking completed agents adds real value. But I would keep them out of the default dashboard grid.

The distinction I'd make for ChatWizard is:

Live monitoring: What's happening right now?
Execution history: What happened, how long did it take, and what was accomplished?
These are complementary, but they serve different purposes.

1. Default dashboard: Live Agents
The primary dashboard should focus on agents that still require monitoring.

Include:

🟢 Working
🟡 Waiting for user input
🔴 Stuck / hanging
🔵 Queued / pending
🟠 Failed, until acknowledged or dismissed
Exclude completed agents from the main grid by default.

Why? If 27 agents are active and another 150 have completed, showing 177 cards defeats the purpose of immediate situational awareness.

One important distinction: a failed agent is no longer running, but it may still require attention. So filtering strictly by alive isn't quite right.

I'd define the default as agents requiring attention or still participating in active work.

2. Completed agents: A separate view
I'd add a simple switch at the top of the dashboard:

[ Live ] [ Completed ] [ All ]

With Live selected by default.

The Completed view could retain the same card-based layout, but emphasize different metrics.

Live agent card	Completed agent card
Current health	Final outcome
Elapsed time	Total execution duration
Current progress	Final completion status
Token consumption	Total tokens consumed
Current goal	Goal and result
Activity indicator	Completion timestamp
This lets you reuse much of the same UI infrastructure.

3. Why completed-agent history is valuable
I see four particularly useful applications.

A. Understanding what actually happened
Imagine launching 12 agents to implement a feature.

Three hours later, all have finished.

You want to know:

Did all 12 succeed?
Which failed?
Which produced meaningful changes?
Which completed without achieving their goal?
Agent completion does not necessarily mean task success.

That's a distinction worth representing explicitly.

B. Execution performance analysis
After accumulating history, ChatWizard could answer:

Which agents consistently take longest?
Which models consume the most tokens?
Which types of goals frequently fail?
How much time was spent waiting versus working?
This starts delivering value beyond monitoring.

C. Agent execution history
This aligns particularly well with ChatWizard's existing DNA.

Today, ChatWizard helps users revisit historical conversations.

Tomorrow, it could help users revisit historical agent executions.

For example:

Find the agent that refactored our authentication middleware last Tuesday.

The user could inspect:

Original goal
Parent chat session
Execution duration
Model
Files modified
Final outcome
This becomes a natural extension of ChatWizard's existing search capabilities.

D. Comparing agent executions
Imagine the same task being attempted twice:

Metric	Attempt 1	Attempt 2
Model	Model A	Model B
Duration	18 min	7 min
Tokens	82K	34K
Outcome	Failed	Succeeded
That's useful information for developers deciding which models and workflows to use.

4. My recommendation for ChatWizard's MVP
I'd keep it deliberately simple.

Dashboard
Three modes:

Live (default): Active, waiting, stuck, and unresolved failures.
Completed: Recently finished executions.
All: Everything within the selected filters.
The existing filters (session, model, goal, time) should apply across all three.

Agent cards
Use the same component for live and completed agents, with status-specific visualizations.

Persistence
Store enough information to reconstruct completed executions:

Agent identity and parent session
Goal
Model
Start and end timestamps
Final status
Token consumption, when available
Result summary, when available
Crucially, don't make historical tracking dependent on the dashboard remaining open. Otherwise, the user loses execution history whenever they close VS Code.

That introduces an implementation requirement: ChatWizard needs a reliable way to discover and reconstruct executions from the underlying agent provider's records.

5. One important architectural implication
I would model an agent's execution separately from the agent itself.

An agent is an actor. An execution is a particular attempt to accomplish a goal.

For example:

Agent: Backend Developer
Execution #1: Implement authentication
Execution #2: Fix authentication tests
Execution #3: Optimize token validation
Each execution has its own lifecycle, metrics, and outcome.

This distinction will become important when you introduce history, comparisons, retries, and analytics.

My conclusion
Include completed agents in the product from day one, but not in the default live-monitoring grid.

I would prioritize:

Live dashboard: Immediate operational awareness.
Completed executions: Historical visibility and inspection.
Execution analytics: Later, once enough reliable data exists.
And there's an interesting strategic consequence:

ChatWizard currently makes past AI conversations useful.

With this addition, it could make past AI work useful.

That's a natural evolution of the product, without requiring ChatWizard to become an agent orchestrator.

One caveat: All of this assumes the underlying providers expose enough execution information. For the first implementation, I would distinguish fields that are directly observable from inferred values, especially progress percentages, health, token usage, and final goal achievement.