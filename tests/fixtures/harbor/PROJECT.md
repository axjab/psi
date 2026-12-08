# Project: harbor

Psi reads this profile to judge relevance and to resolve names.

## Purpose

Harbor is the berth scheduling platform for the Port of Valmar. It plans which vessel moors at which berth and when, replans when vessel ETAs change, and exports berth usage to billing. Owner and tech lead: Alex Moreau.

## Scope

In scope:
- berth planning and optimisation, ETA ingest, tide data, billing export, deployment and operations of Harbor
- port authority rules and data protection requirements that affect Harbor
- the Harbor team's decisions, problems, tasks and research

Out of scope:
- office logistics, social events, unrelated company news
- vendor marketing that does not concern Harbor's components

## Components

- berth-scheduler: optimiser and replanning service (OR-Tools CP-SAT)
- eta-ingest: vessel ETA feed from the AIS provider SeaTrack
- tide-service: tide predictions and draft limits
- billing-export: nightly CSV export of berth usage for finance

## Aliases

- berth scheduler: scheduler, optimizer, optimiser, planner
- eta ingest: eta feed, ais ingest, seatrack feed
- tide service: tide api, tides, tide data
- billing export: billing job, csv export, finance export

## Conventions

- Record keys: `<area>.<subject>.<aspect>`, for example `scheduler.replan.latency`.
