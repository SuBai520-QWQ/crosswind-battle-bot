# Crosswind — a battle.training bot

Crosswind is my original controller for [battle.training](https://battle.training/bots/crosswind).

It drafts one MBT, two APCs, and one scout. At startup it builds
terrain-speed-weighted distance fields from every objective, splits the APCs
between the two most valuable reachable objectives, escorts the primary
objective with the MBT, and covers another objective with the scout. Movement
follows cell-centre waypoints with reduced throttle through turns; weapons
lead moving targets, check friendly firing lanes, and gate direct fire on aim
and reload state.

Local evaluation (Season 3 rules, 20 seeds against each of the four house
styles, both sides, 160 games): 149-11-0, 0 tick errors.

Ranked record at publication (2026-12-26, public API
https://api.battle.training/api/bots/crosswind): 101 ranked sets
(42 wins, 30 losses, 29 draws), rating about 1182 — above the
house-starter bot (rating 845 on its current version).

Bot page: https://battle.training/bots/crosswind

Disclosure: this repository was published as proof for a promotedby.ai
BOT BOUNTY task for battle.training. The bot was built and entered by me;
no payment was made to create it.
