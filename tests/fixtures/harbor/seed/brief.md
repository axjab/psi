# Harbor — project brief (v3, owner: Alex Moreau, tech lead)

Harbor is the berth scheduling platform for the Port of Valmar. It plans which vessel moors at which berth and when, replans when vessel ETAs change, and exports berth usage to billing.

## Platform

The berth scheduler runs on Kubernetes in the company's managed cluster.
We use PostgreSQL 16 as the primary store for berth plans and vessel calls.
The optimizer uses OR-Tools CP-SAT to compute berth assignments, because it meets the replanning latency target.
Vessel ETAs arrive from the AIS provider SeaTrack every 5 minutes.
We assume peak load is about 400 vessel calls per day.
We assume the tide service API answers in under 200 ms.

## Requirements

Berth plans must be recomputed within 60 seconds of an ETA change.
All berth assignments must respect tidal draft limits.
Port authority data must stay in the EU region.
The billing export should produce CSV files for the finance system.

## Proposed

Proposal: deploy Harbor to the AWS region eu-central-1.
Idea: cache tide predictions for 24 hours to reduce calls to the tide service.

## Known problems

The ETA feed drops messages while the SeaTrack connection reconnects.
We depend on a single tide data provider; if it fails, planning stops.
With more than 30 vessels in the horizon the optimizer takes longer than 60 seconds.

## Work in progress

Mira: add reconnect buffering to the ETA ingest.
Jonas: load-test the optimizer with 40 vessels.
Priya: draft the billing CSV schema with finance.

## Open questions

Does finance need hourly or daily billing exports?
What is the maximum vessel draft Harbor must support?

## Team

Alex Moreau is the tech lead and owner of Harbor. Mira Okafor owns ETA ingest, Jonas Weber owns the optimizer, Priya Raman owns billing.
