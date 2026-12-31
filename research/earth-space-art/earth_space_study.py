"""Imaginary sites, abstract vertical datums and masked synthetic spectral bands."""
from math import cos, exp, sin

from art_inputs import InputError, integer
from art_mapping import Feature
from fixture_inputs import reading, series, source


def _raster(name, domain, units, rows, columns, sampler):
    return source("raster", name, units, {"shape": [rows, columns], "axisUnits": ["m", "m"],
                  "cells": [sampler(i, j) for i in range(rows) for j in range(columns)]},
                  frame="screen-y-down", domain=domain)


def fixtures():
    tide = [(1.2*sin(i*.17), 7+.8*cos(i*.15), .5*sin(i*.2), .2*cos(i*.19), 32+i*.02, 4+i*.01)
            for i in range(60)]
    ocean = series("imaginary-tide", ("m","s","m/s","m/s","PSU","NTU"), tide, domain="oceanographic")
    depth = _raster("shelf-relief", "oceanographic", "m", 12, 16,
                    lambda y,x: reading(18+3*y+6*sin(x*.4)))
    forest = _raster("canopy-grid", "environmental", ("ratio","lx","dB"), 10, 10,
                     lambda y,x: reading((.28+.13*cos(y*.31+x*.1), 25000+9000*sin(x*.14), 40+y*.7)))
    seismic = series("three-axis-ribbon", ("m","m","m"),
                     [(sin(i*.18)*exp(-((i-60)/16)**2), .6*cos(i*.21), .2*sin(i*.34)) for i in range(120)],
                     spacing_us=10_000, domain="geological")
    sky = _raster("spectral-scan", "astronomical", ("ratio","ratio","ratio"), 12, 12,
                  lambda y,x: reading(None,"missing") if x in {3,4} and y<5
                  else reading(tuple(max(0,1-((x-u)**2+(y-v)**2)/85) for u,v in [(3,4),(8,6),(5,9)])))
    brightness = series("brightness", "ratio", [.42+.2*sin(i*.45) for i in range(64)], domain="astronomical")
    return {"tide": ocean, "depth": depth, "canopy": forest, "seismic": seismic,
            "spectral-sky": sky, "brightness": brightness}


def scan(dataset, channel, *, frame, cell_pitch_m, positive_depth=False, reverse=False,
         step_us=80_000):
    if (dataset.kind != "raster" or frame != "fixture-grid-v1" or not 0 < cell_pitch_m <= 100
            or not 0 <= channel < len(dataset.channels)):
        raise InputError("field_reference")
    integer(step_us, 1, 1_000_000)
    dimensions, _, cells = dataset.payload
    if positive_depth and (dataset.channels[channel].dimension != "length" or
                           any(c.value is not None and c.value[channel] < 0 for c in cells)):
        raise InputError("depth_convention")
    ncols = dimensions[1]
    cols = list(range(ncols))
    if reverse:
        cols.reverse()
    order = [row*ncols+col for row in range(dimensions[0]) for col in cols]
    return tuple(Feature(idx, tick*step_us, cells[idx].status,
                         None if cells[idx].value is None else cells[idx].value[channel],
                         None if cells[idx].uncertainty is None else cells[idx].uncertainty[channel])
                 for tick, idx in enumerate(order))
