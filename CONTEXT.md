# NZ Solar Stats

Estimates New Zealand's distributed solar at each grid exit point: how much is installed, what it's producing every 10 minutes, and the energy it has produced each day since July 2015.

## Language

### Places

**GXP**:
A grid exit point, where the national grid supplies a local network; the unit every estimate is made for.
_Avoid_: node

**Weather points**:
Where a GXP's weather is taken: the forecast at its population-weighted centre, and the satellite at the pixels its people live in, each weighted by its share of them.
_Avoid_: location (also used for the GXP itself), pixels (only part of it)

### Sunlight

**Scan**:
One of Himawari-9's full-disk images, taken every 10 minutes; New Zealand is all in its ninth segment.
_Avoid_: image, frame

**Background**:
How bright a pixel looks under a clear sky at a time of day, from the fortnight of scans nearest it. A reading is complete once its background has the whole fortnight.
_Avoid_: baseline, clear-sky reference

**Satellite reading**:
The sunlight (global, direct and diffuse) at a GXP for one satellite scan, labelled at the end of the scan.
_Avoid_: observation, irradiance (on its own)

**Himawari readings**:
Satellite readings worked out from Himawari-9's own scans: the primary source of sunlight for times that have already happened.
_Avoid_: our retrieval, scan readings

**JAXA readings**:
Satellite readings from Open-Meteo's copy of JAXA's irradiance, used for days that have no Himawari readings.
_Avoid_: Open-Meteo satellite

**Re-work**:
Working Himawari readings out again from the reflectances kept from each scan, after the way sunlight is worked out from them changes. Nothing is downloaded again.
_Avoid_: recompute, re-read

**Re-read**:
Reading Himawari's scans again from the start, after what's kept of each scan changes.
_Avoid_: re-work, re-ingest

### Farms

**Metered reading**:
A solar farm's own measured export, from its operator; at present only Rānui's.
_Avoid_: reading (on its own), farm reading
