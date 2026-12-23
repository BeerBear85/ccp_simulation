"""Sculpts the rider and bakes him into src/rider.bin + src/rider_color.webp / rider_normal.webp / rider_rough.webp.

The rider is modelled as distance fields (body, vest, shorts, head, helmet, gloves, boots), meshed, reduced, unwrapped and
skinned; cloth folds, seams, stitching and contact shading are baked from the full-detail fields into the textures.
Everything is generated here: no third-party model. Inputs: src/vest_texture.jpg and src/face_texture.jpg (user's photos).
Outputs are committed, so this only needs to run when the rider's shape or outfit changes:
    pip install numpy scikit-image xatlas fast-simplification opencv-python-headless
    python tools/build_rider.py
Bind space (m): x = rider's left, y = up, z = chest forward. Segment lengths follow de Leva (1996) at 1.80 m, as PHYS.
"""
import os, sys, struct, json, time
import numpy as np, cv2, xatlas, fast_simplification
from skimage import measure

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
F = np.float32
ATLAS = int(os.environ.get('RIDER_ATLAS', 1536))

# ---------- skeleton (bind pose) ----------
def unit(v): v = np.asarray(v, float); return v / np.linalg.norm(v)
THIGH, SHIN, UARM, FARM = 0.437, 0.449, 0.291, 0.278
def side(v, s): return np.array([v[0] * s, v[1], v[2]], float)          # s = +1 left, -1 right
HIP = np.array([0.092, 0.985, 0.0]); THIGH_D = unit([0.16, -0.86, 0.48]); KNEE = HIP + THIGH * THIGH_D; ANKLE = KNEE - [0, SHIN, 0]
SHO = np.array([0.178, 1.475, -0.012]); UARM_D = unit([0.56, -0.82, 0.02]); ELB = SHO + UARM * UARM_D; FARM_D = unit([0.44, -0.74, 0.50]); WRI = ELB + FARM * FARM_D
HAND_Y = FARM_D; HAND_Z = unit(np.array([-1, -0.1, 0.35]) - np.dot([-1, -0.1, 0.35], HAND_Y) * HAND_Y); HAND_X = np.cross(HAND_Y, HAND_Z)   # y to the fingertips, z out of the palm
NECK = np.array([0, 1.515, -0.016]); HEAD0 = np.array([0, 1.694, 0.016])                    # head origin = eye line, between the ears
CLAV = np.array([0.03, 1.452, 0.0]); DECK = ANKLE[1] - 0.12                                  # board deck under the boot
F_P = np.array([0, 0.088, 0.0]); CURL0 = np.radians(32); F_M = F_P + 0.043 * np.array([0, np.cos(CURL0), np.sin(CURL0)])   # finger joints, hand frame
T_P = np.array([-0.034, 0.022, 0.008])
BONES = ['pelvis', 'belly', 'chest', 'neck', 'head'] + [b + s for s in 'LR' for b in
         ['clav', 'shoH', 'uarm', 'elbH', 'farm', 'farmT', 'hand', 'finP', 'finM', 'thumb', 'hipH', 'thigh', 'kneeH', 'shin', 'foot']]
B = {n: i for i, n in enumerate(BONES)}
def hand_pt(q, s): return side(WRI + q[0] * HAND_X + q[1] * HAND_Y + q[2] * HAND_Z, s)
PIVOT = {'pelvis': [0, 1.02, 0], 'belly': [0, 1.10, 0], 'chest': [0, 1.18, 0], 'neck': NECK, 'head': [0, 1.598, 0.0]}
for s_, sg in (('L', 1), ('R', -1)):
    PIVOT.update({'clav' + s_: side(CLAV, sg), 'shoH' + s_: side(SHO, sg), 'uarm' + s_: side(SHO, sg), 'elbH' + s_: side(ELB, sg), 'farm' + s_: side(ELB, sg),
                  'farmT' + s_: side(ELB + 0.6 * FARM * FARM_D, sg), 'hand' + s_: side(WRI, sg), 'finP' + s_: hand_pt(F_P, sg), 'finM' + s_: hand_pt(F_M, sg), 'thumb' + s_: hand_pt(T_P, sg),
                  'hipH' + s_: side(HIP, sg), 'thigh' + s_: side(HIP, sg), 'kneeH' + s_: side(KNEE, sg), 'shin' + s_: side(KNEE, sg), 'foot' + s_: side(ANKLE, sg)})

# ---------- distance-field toolbox (p: N x 3 float32) ----------
def ln(v): return np.sqrt(np.einsum('ij,ij->i', v, v))
def ell(p, c, r):
    q = (p - np.array(c, F)); r = np.array(r, F); k0 = ln(q / r); k1 = ln(q / (r * r)); return k0 * (k0 - 1) / np.maximum(k1, 1e-6)
def sph(p, c, r): return ln(p - np.array(c, F)) - F(r)
def seg_t(p, a, b): a = np.array(a, F); d = np.array(b, F) - a; return np.clip(((p - a) @ d) / F(d @ d), 0, 1)
def cone(p, a, b, ra, rb):                                                    # rounded cone (radius interpolated along the axis)
    t = seg_t(p, a, b); a = np.array(a, F); d = np.array(b, F) - a; return ln(p - a - t[:, None] * d) - (ra + (rb - ra) * t)
def prof(p, a, b, ts, rs):                                                    # limb with a radius profile along the axis
    t = seg_t(p, a, b); a = np.array(a, F); d = np.array(b, F) - a; return ln(p - a - t[:, None] * d) - np.interp(t, ts, rs).astype(F)
def box(p, c, h, r):
    q = np.abs(p - np.array(c, F)) - (np.array(h, F) - F(r)); return ln(np.maximum(q, 0)) + np.minimum(q.max(1), 0) - F(r)
def smin(a, b, k): h = np.maximum(k - np.abs(a - b), 0) / k; return np.minimum(a, b) - h * h * k * F(0.25)
def smax(a, b, k): return -smin(-a, -b, k)
def S(a, b, x): t = np.clip((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t)
def hsh(i): n = (i[:, 0] * 127 + i[:, 1] * 311 + i[:, 2] * 743).astype(np.int64); n = (n ^ (n >> 3)) * 73856093 & 0x7fffffff; return ((n ^ (n >> 11)) % 10007 / 10007.0).astype(F)
def noise(p):                                                                 # value noise, 0..1
    i = np.floor(p).astype(np.int64); f = (p - i).astype(F); f = f * f * (3 - 2 * f); o = 0
    for dx in (0, 1):
        for dy in (0, 1):
            for dz in (0, 1):
                w = (f[:, 0] if dx else 1 - f[:, 0]) * (f[:, 1] if dy else 1 - f[:, 1]) * (f[:, 2] if dz else 1 - f[:, 2]); o = o + w * hsh(i + [dx, dy, dz])
    return o
def ridge(x): return 1 - np.abs(np.sin(x))                                    # sharp crests between soft valleys: compressed cloth
def mirror(p): q = p.copy(); q[:, 0] = np.abs(q[:, 0]); return q

# ---------- body ----------
def d_torso(p):
    q = mirror(p)
    d = ell(p, [0, 0.995, -0.004], [0.158, 0.105, 0.112])
    d = smin(d, sph(q, [0.066, 0.945, -0.052], 0.084), 0.05)
    d = smin(d, ell(p, [0, 1.115, -0.002], [0.134, 0.125, 0.093]), 0.07)
    d = smin(d, ell(p, [0, 1.300, -0.008], [0.156, 0.185, 0.112]), 0.07)
    d = smin(d, ell(q, [0.068, 1.365, 0.052], [0.082, 0.062, 0.050]), 0.05)
    d = smin(d, ell(q, [0.105, 1.33, -0.052], [0.062, 0.125, 0.050]), 0.05)
    d = smin(d, cone(q, [0, 1.455, -0.020], [0.150, 1.468, -0.014], 0.066, 0.056), 0.06)
    return smin(d, cone(q, [0.115, 1.475, -0.020], [0.028, 1.560, -0.020], 0.040, 0.045), 0.045)
def d_uarm(p, s):
    a, b = side(SHO, s), side(ELB, s); d = prof(p, a, b, [0, .25, .5, .8, 1], [.054, .053, .050, .043, .041]); u = side(UARM_D, s)
    d = smin(d, sph(p, a + [0.004 * s, -0.004, 0], 0.061), 0.04)
    d = smin(d, ell(p, a + 0.15 * u + [0, 0, 0.018], [0.034, 0.075, 0.032]), 0.03)     # biceps
    return smin(d, ell(p, a + 0.13 * u + [0, 0, -0.022], [0.036, 0.085, 0.030]), 0.03)  # triceps
def d_farm(p, s):
    a, b = side(ELB, s), side(WRI, s); return smin(prof(p, a, b, [0, .15, .4, .8, 1], [.041, .044, .040, .030, .029]), sph(p, a + [0.006 * s, 0.03, -0.012], 0.030), 0.03)
def d_thigh(p, s):
    a, b = side(HIP, s), side(KNEE, s); d = prof(p, a, b, [0, .2, .5, .8, 1], [.088, .089, .078, .062, .056]); t = side(THIGH_D, s)
    d = smin(d, ell(p, a + 0.25 * t + [0.01 * s, 0.018, 0.034], [0.050, 0.130, 0.040]), 0.05)      # quadriceps
    return smin(d, ell(p, a + 0.24 * t + [0, -0.012, -0.032], [0.046, 0.120, 0.036]), 0.05)        # hamstrings
def d_shin(p, s):
    a, b = side(KNEE, s), side(ANKLE, s); d = prof(p, a, b, [0, .12, .35, .7, 1], [.052, .050, .049, .037, .036])
    d = smin(d, ell(p, a + [0.004 * s, -0.13, -0.034], [0.044, 0.105, 0.034]), 0.04)               # calf
    return smin(d, ell(p, a + [0, 0.004, 0.034], [0.036, 0.045, 0.026]), 0.03)                     # kneecap
def limbs(p):
    out = []
    for s in (1, -1): out.append((d_uarm(p, s), d_farm(p, s), d_thigh(p, s), d_shin(p, s)))
    return out
def joint_folds(p, s):                                                        # neoprene bunching: rings on the inside of elbow and knee, armpit
    w = noise(p * 34) * 2.2; o = 0
    for c, ax, ins, lam, amp, rad in ((ELB, unit(UARM_D + FARM_D), unit(FARM_D - UARM_D), .021, .0052, .085), (KNEE, unit(THIGH_D - [0, 1, 0]), unit([0, -1, 0] - THIGH_D), .026, .0062, .11),
                                      (ANKLE + [0, .16, 0], [0, -1, 0], [0, 0, -1], .022, .0042, .08), (WRI - .06 * FARM_D, FARM_D, HAND_Z, .017, .0028, .06), (SHO + [.0, -.05, 0], UARM_D, unit([-1, -.3, .4]), .026, .005, .085)):
        c, ax, ins = side(c, s), side(ax, s), side(ins, s); r = p - c.astype(F); u = r @ ax.astype(F); m = r @ ins.astype(F)
        o = o + amp * (ridge(np.pi * u / lam + w + 9 * m) - .45) * np.exp(-(ln(r) / rad) ** 2 * 1.6) * (0.35 + 0.65 * S(-.03, .04, m))
    return o
def suit(p, detail=False):
    d = d_torso(p); L = limbs(p)
    for u, f, t, sh in L:
        d = smin(d, smin(u, f, 0.03), 0.045); d = smin(d, smin(t, sh, 0.035), 0.05)
    d = smin(d, cone(p, [0, 1.46, -.022], [0, 1.57, -.017], .072, .0635), .03); d = smax(d, p[:, 1] - (1.556 - .28 * p[:, 2]), .006)   # crew collar, lower in front
    d = d - F(0.003)
    if True:
        for s in (1, -1): d = d - joint_folds(p, s) * (1.0 if detail else 0.7)
        d = d - 0.0035 * (ridge(np.pi * p[:, 1] / .030 + 2.4 * noise(p * 22)) - .45) * np.exp(-((p[:, 1] - 1.10) / .06) ** 2)   # waist
    if detail:
        d = d - 0.0011 * (noise(p * 60) - .5) - 0.0010 * suit_seams(p)
        q = side_near(p); kn = (q - KNEE.astype(F)); pad = S(.075, .062, np.sqrt(kn[:, 0] ** 2 + (kn[:, 1] * .75) ** 2)) * S(.0, .02, kn[:, 2])
        hexa = np.abs(np.sin(kn[:, 0] * 190)) * np.abs(np.sin(kn[:, 1] * 165 + kn[:, 0] * 95)); d = d - pad * (0.0022 + 0.0014 * S(.15, .4, hexa))
    # the ends disappear inside gloves and boots
    return d
def side_near(p): return mirror(p)
def suit_seams(p):                                                            # flatlock seams: 1 on the seam, 0 away from it
    q = side_near(p); lines = []
    r = q - SHO.astype(F); lines.append(np.where(r @ UARM_D.astype(F) > .05, np.abs(r[:, 2] + .006), 1))
    e = q - ELB.astype(F); lines.append(np.abs(e @ FARM_D.astype(F) - .035) + 1.0 * (e @ FARM_D.astype(F) < -.05))
    k = q - KNEE.astype(F); lines.append(np.where((k[:, 1] < .02) | (q[:, 1] < .9), np.abs(k[:, 2] + .004) + (q[:, 0] < KNEE[0]) * 1.0, 1)); lines.append(np.abs(k[:, 1] + .085) + (k[:, 1] > .3) * 1.0)
    return np.exp(-(np.minimum.reduce(lines) / .0022) ** 2)

# ---------- impact vest, boardshorts ----------
def vest_cuts(p):                                                             # > 0 outside the vest's outline: hem, armholes, neck
    q = mirror(p); hem = (1.052 + 0.012 * np.cos(p[:, 0] * 14) * (p[:, 2] < 0)) - p[:, 1]
    arm = 0.082 - (ln((q - np.array([0.196, 1.452, -0.006], F)) * np.array([1.0, .80, 1.0], F)))
    neck = 0.094 - ln((p - np.array([0, 1.585, 0.020], F)) * np.array([1, .95, .84], F))
    return np.maximum(np.maximum(hem, arm), neck)
def vest(p, detail=False):
    d = smax(d_torso(p) - F(0.026), vest_cuts(p), 0.016); d = smax(d, p[:, 1] - 1.545, 0.01)
    y, x, z = p[:, 1], p[:, 0], p[:, 2]; q = mirror(p); back = S(.02, -.02, z)
    grooves = [np.abs(y - (1.13 + .02 * back)), np.abs(y - (1.215 + .015 * back)), np.abs(y - 1.305), np.where(np.abs(x) < .115, np.abs(y - 1.395), 1), np.abs(np.abs(np.arctan2(q[:, 0] / .19, -z / .145)) - np.pi / 2 - .15) * .14, np.abs(np.abs(np.arctan2(q[:, 0] / .19, -z / .145)) - np.pi / 2 + .15) * .14]
    g = np.minimum.reduce(grooves); d = d + 0.0070 * np.exp(-(g / .0065) ** 2)
    d = d - 0.0025 * (noise(p * np.array([26, 34, 26], F)) - .5)
    if detail:
        zipd = np.abs(x) + (z < 0.02) * 1.0; d = d - 0.0026 * S(.0105, .0085, zipd) + 0.0024 * S(.0045, .003, zipd) * 0 - 0.0014 * S(.0035, .0025, zipd) * (np.sin(y * 1250) > 0)
        e = -vest_cuts(p); d = d - 0.0016 * S(.0125, .0105, e); d = d + .0008 * np.exp(-((g - .009) / .0013) ** 2) - .0006 * (noise(p * 95) - .5)
    return d
def shorts_axis(p, s): t = (p - side(HIP, s).astype(F)) @ side(THIGH_D, s).astype(F); return t
HEM = 0.262
def shorts(p, detail=False):
    q = mirror(p); t = shorts_axis(q, 1); body = smin(ell(p, [0, 0.995, -0.004], [0.158, 0.105, 0.112]), sph(q, [0.066, 0.945, -0.052], 0.084), 0.05)
    a = HIP.astype(F); b = (HIP + HEM * THIGH_D).astype(F); leg = smin(prof(q, HIP, HIP + (HEM + .03) * THIGH_D, [0, .5, 1], [.092, .098, .101]), d_thigh(q, 1) - F(.023), .025)
    d = smin(body - F(0.013), leg, 0.055); d = smax(d, t - HEM, 0.006); d = smax(d, p[:, 1] - 1.052, 0.006)
    r = q - KNEE.astype(F); w = noise(p * 13) * 3.0 + noise(p * 31) * 1.0
    ang = np.arctan2(q[:, 0] - (a[0] + t * THIGH_D[0]), q[:, 2] - (a[2] + t * THIGH_D[2]))
    drape = 0.0085 * (ridge(ang * 3.4 + w + t * 7) - .42) * S(.04, HEM, t) + 0.0075 * (ridge(np.pi * (t + .35 * q[:, 0]) / .034 + w) - .45) * np.exp(-((t - .02) / .06) ** 2) * S(-.03, .06, p[:, 2])
    d = d - drape - .006 * (ridge(np.pi * (t + .5 * q[:, 0]) / .040 + w) - .45) * np.exp(-((t - .06) / .05) ** 2) * S(.0, -.06, p[:, 2])
    d = smax(d, -smax(smax(d + F(.009), HEM - .032 - t, .003), d_shell(leg), .003), .002)   # hollow at the hem
    if detail:
        belt = p[:, 1] - 1.018; d = d - 0.0022 * S(-.001, .002, belt) - .0012 * (np.sin(p[:, 0] * 520) > 0) * S(0, .004, belt)
        d = d + 0.0011 * np.exp(-((t - (HEM - .022)) / .0011) ** 2) + .001 * np.exp(-(shorts_side(q) / .0014) ** 2) + .001 * np.exp(-((np.abs(p[:, 0]) + (p[:, 2] < 0) * 1.0) / .0012) ** 2) * (p[:, 1] > .93)
        cord = np.minimum(np.abs(np.abs(p[:, 0]) - .012 - .10 * (1.03 - p[:, 1])), 1) + (p[:, 2] < 0) * 1.0 + (p[:, 1] < .965) * 1.0 + (p[:, 1] > 1.03) * 1.0; d = d - .0028 * S(.0034, .0016, cord)
        d = d - .0007 * (noise(p * 70) - .5)
    return d
def d_shell(leg): return leg - F(.004)
def shorts_side(q): t = shorts_axis(q, 1); return np.abs(q[:, 2] - (HIP[2] + t * THIGH_D[2]) + .004) + (q[:, 0] < HIP[0]) * 1.0

# ---------- head and helmet (local: eye line at y = 0) ----------
def head(p, detail=False):
    h = p - HEAD0.astype(F); q = mirror(h)
    d = ell(h, [0, .035, -.012], [.0755, .085, .097]); d = smin(d, ell(h, [0, -.038, .026], [.0605, .080, .062]), .03)
    d = smin(d, cone(q, [.050, -.062, -.004], [.012, -.104, .062], .019, .017), .025); d = smin(d, ell(q, [0, -.100, .068], [.023, .017, .016]), .02)
    d = smin(d, sph(q, [.044, -.020, .056], .021), .025); d = smin(d, cone(q, [0, .019, .083], [.036, .019, .066], .010, .010), .016)
    d = smax(d, -sph(q, [.0315, -.001, .1045], .0150), .018); d = smin(d, sph(q, [.0312, -.0010, .0735], .0126), .006)
    d = smin(d, cone(h, [0, .008, .085], [0, -.030, .1035], .0072, .0100), .014); d = smin(d, sph(q, [.0108, -.0345, .0945], .0078), .009)
    d = smin(d, ell(h, [0, -.0630, .0855], [.024, .0100, .0090]), .012)
    ear = smax(ell(q, [.0775, -.010, -.012], [.0105, .032, .020]), -ell(q, [.086, -.008, -.006], [.008, .020, .012]), .004); d = smin(d, ear, .007)
    neck = cone(p, [0, 1.485, -.022], [0, 1.620, -.010], .0620, .0565); neck = smin(neck, cone(mirror(p), [.018, 1.492, .036], [.056, 1.612, -.010], .014, .016), .02)
    d = smin(d, neck, .03)
    if detail:
        d = d - .0003 * (noise(p * 160) - .5); d = d - hair_mask(h) * (.004 + .0045 * ridge(h[:, 0] * 420 + 160 * h[:, 2] + 5 * noise(p * 70)))
    else: d = d - hair_mask(h) * F(.005)
    return d
def hair_mask(h):                                                             # nape, sides and a fringe that show below the helmet
    a = np.arctan2(np.abs(h[:, 0]), h[:, 2]); low = np.interp(a, [0, .9, 1.25, 1.7, 2.3, 3.15], [.045, .035, -.004, -.018, -.058, -.066]); return S(-.004, .006, h[:, 1] - low) * S(1.0, .8, h[:, 1] / .09)
def helmet_edge(h): return np.interp(h[:, 2], [-.115, -.06, .0, .055, .10], [-.040, -.034, .000, .040, .052])
def helmet(p, detail=False):
    h = p - HEAD0.astype(F); q = mirror(h); out = ell(h, [0, .038, -.012], [.0975, .1035, .1205])
    d = smax(out, -(out + F(.015)), .004); d = smax(d, helmet_edge(h) - h[:, 1], .007)
    d = d - .0032 * np.exp(-((h[:, 1] - helmet_edge(h) - .030) / .0085) ** 2)     # raised band above the rim
    vent = np.minimum.reduce([box(q, [.030, .125, z], [.0065, .05, .017], .005) for z in (-.055, .0, .045)]); d = smax(d, -vent, .004)
    back = box(q, [.026, .055, -.125], [.0065, .013, .04], .005); d = smax(d, -back, .004)
    if detail: d = d - .0003 * (noise(p * 260) - .5) + .0008 * np.exp(-((h[:, 1] - helmet_edge(h) - .007) / .0012) ** 2)
    return d
def pads(p, detail=False):                                                    # ear pads, liner and chin strap
    h = p - HEAD0.astype(F); q = mirror(h); d = ell(q, [.0845, -.020, -.008], [.0135, .042, .036])
    d = smin(d, smax(ell(h, [0, .036, -.012], [.084, .090, .107]), helmet_edge(h) - .006 - h[:, 1], .006), .006)
    pts = [[.082, -.048, .010], [.066, -.092, .030], [.036, -.122, .046], [0, -.129, .050]]
    for a, b in zip(pts[:-1], pts[1:]): d = smin(d, cone(q, a, b, .0048, .0048), .004)
    d = np.minimum(d, box(h, [.052, -.108, .038], [.010, .008, .007], .003))
    if detail: d = d - .0007 * (noise(p * 120) - .5) - .0012 * S(.012, .009, np.abs(ln((q - np.array([.09, -.02, -.008], F)) * np.array([.2, 1, 1.15], F)) - .022))
    return d

# ---------- gloves (hand frame) and boots (boot frame) ----------
def to_hand(p, s): r = side_pts(p, s) - WRI.astype(F); return np.stack([r @ HAND_X.astype(F), r @ HAND_Y.astype(F), r @ HAND_Z.astype(F)], 1)
def side_pts(p, s): q = p.copy(); q[:, 0] *= s; return q
FX, FL = (-.030, -.0102, .0098, .0288), (.94, 1.03, 1.0, .82)                  # index … little finger: position across the palm, relative length
def glove(h, detail=False):
    d = box(h, [0, .046, -.002], [.041, .049, .0145], .013); d = smin(d, ell(h, [-.024, .030, .009], [.018, .028, .012]), .012); d = smin(d, ell(h, [.024, .034, .008], [.015, .032, .010]), .012)
    d = smin(d, cone(h, [0, -.035, 0], [0, .012, 0], .0345, .031), .02)
    for x, l in zip(FX, FL):
        a = np.array([x, .086 + .004 * (l - 1) * 20, -.001]); c = CURL0; u = np.array([0, np.cos(c), np.sin(c)]); b = a + .043 * l * u; c2 = 2.0 * c; v = np.array([0, np.cos(c2), np.sin(c2)]); e = b + .027 * l * v; c3 = 2.7 * c; f = e + .017 * l * np.array([0, np.cos(c3), np.sin(c3)])
        g = smin(smin(cone(h, a, b, .0106, .0098), cone(h, b, e, .0098, .0090), .004), cone(h, e, f, .0090, .0080), .004); d = smin(d, g, .0045)
    a = T_P; b = a + [-.022, .026, .012]; e = b + [-.006, .026, .012]; d = smin(d, smin(cone(h, a, b, .0145, .0115), cone(h, b, e, .0112, .0092), .005), .009)
    if detail:
        d = d - .0014 * S(.0135, .012, np.abs(h[:, 1] + .010)) - .0004 * (np.sin(h[:, 1] * 900) * np.sin(h[:, 0] * 900) > .2) * (np.abs(h[:, 1] + .010) < .012)
        d = d - .0018 * S(.0, .004, -h[:, 2]) * (np.abs(np.sin(h[:, 0] * 157 + .15)) > .35) * S(.075, .080, h[:, 1]) * S(.098, .092, h[:, 1]); d = d - .0008 * (noise(h * 150) - .5) + .0010 * (ridge(h[:, 1] * 190 + 3 * noise(h * 60)) - .5) * S(.004, .010, h[:, 2]) * S(.10, .08, h[:, 1])
    return d
def to_boot(p, s): q = side_pts(p, s); return q - np.array([ANKLE[0], DECK, ANKLE[2]], F)
def boot(b, detail=False):                                                    # y = 0 on the deck, z towards the toes, ankle joint at y = 0.12
    foot = smin(cone(b, [0, .068, -.045], [0, .058, .105], .053, .047), ell(b, [0, .052, .110], [.052, .038, .056]), .03); foot = smin(foot, ell(b, [0, .062, -.052], [.047, .052, .042]), .03)
    foot = smin(foot, cone(b, [0, .115, .012], [0, .072, .075], .046, .040), .03)
    shaft = prof(b, [0, .08, -.008], [0, .285, -.012], [0, .3, .7, 1], [.056, .055, .062, .066]); d = smin(foot, shaft, .035); d = smax(d, .018 - b[:, 1], .006)
    top = b[:, 1] - (.268 - .10 * b[:, 2]); inner = cone(b, [0, .19, -.012], [0, .32, -.014], .044, .052); d = smax(d, top, .010); d = smax(d, -inner, .008)
    sole = smax(box(b, [0, .013, .020], [.0555, .013, .160], .010), -box(b, [0, -.004, .02], [.03, .006, .10], .003), .003); d = np.minimum(d, sole)
    tongue = smax(smax(np.abs(shaft - .004) - .005, np.abs(b[:, 0]) - .034, .008), np.maximum(.16 - b[:, 1], b[:, 1] - (.297 - .12 * b[:, 2])), .006); d = smin(d, smax(tongue, -b[:, 2], .004), .006)
    for y0, k, w in ((.128, .55, .017), (.182, .12, .016), (.238, .02, .016)):                    # straps: instep, ankle, shin
        u = b[:, 1] - (y0 - k * b[:, 2]); st = smax(np.minimum(foot, shaft) - .0075, np.abs(u) - w, .003); d = smin(d, st, .002)
    if detail:
        st = boot_straps(b); d = d - .0010 * (st > .5) * (np.sin(b[:, 0] * 700) > -.2) * (np.abs(b[:, 0]) > .02)
        lace = (np.abs(b[:, 0]) < .022) & (b[:, 2] > .02); d = d - .0022 * lace * (1 - st) * S(.55, .85, np.abs(np.sin((b[:, 1] - .6 * np.abs(b[:, 0])) * 170)))
        d = d + .0014 * np.exp(-((b[:, 1] - .046 - .02 * np.cos(b[:, 2] * 14)) / .0014) ** 2) - .0005 * (noise(b * 140) - .5) + .0010 * np.exp(-((np.abs(b[:, 2] + .012) + (b[:, 1] < .09)) / .0014) ** 2)
        d = d - .0016 * (ridge(b[:, 1] * 230 + 3 * noise(b * 40)) - .5) * np.exp(-((b[:, 1] - .135) / .03) ** 2) * S(.0, .03, -b[:, 2])
    return d
def boot_straps(b): return np.maximum.reduce([S(w + .001, w - .001, np.abs(b[:, 1] - (y0 - k * b[:, 2]))) for y0, k, w in ((.128, .55, .017), (.182, .12, .016), (.238, .02, .016))]) * (b[:, 1] > .035)

# ---------- meshing ----------
def mesh(fn, lo, hi, h, faces):
    lo = np.array(lo, F); n = np.ceil((np.array(hi, F) - lo) / (4 * h)).astype(int); ax = [lo[i] + 4 * h * (np.arange(n[i]) + .5) for i in range(3)]
    G = np.stack(np.meshgrid(*ax, indexing='ij'), -1).reshape(-1, 3).astype(F); c = fn(G); near = np.abs(c) < 4 * h * 1.25; vol = np.repeat(np.repeat(np.repeat(c.reshape(n), 4, 0), 4, 1), 4, 2).astype(F)
    sub = np.stack(np.meshgrid(*[np.arange(4)] * 3, indexing='ij'), -1).reshape(-1, 3); cells = np.argwhere(near.reshape(n))
    idx = (cells[:, None, :] * 4 + sub[None]).reshape(-1, 3); pts = (lo + h * (idx + .5)).astype(F); out = np.empty(len(pts), F)
    for i in range(0, len(pts), 400000): out[i:i + 400000] = fn(pts[i:i + 400000])
    vol[idx[:, 0], idx[:, 1], idx[:, 2]] = out; v, f, _, _ = measure.marching_cubes(vol, 0.0, spacing=(h, h, h)); v = v.astype(F) + lo + h * .5
    v, f = biggest(v, f[:, ::-1])
    v, f = fast_simplification.simplify(v, f.astype(np.int32), target_count=faces, agg=4); v = np.asarray(v, F); f = np.asarray(f)
    for _ in range(2): e = fn(v); v = v - (e[:, None] * grad(fn, v, .002)).astype(F)     # back onto the surface
    return v, f
def biggest(v, f, keep=.02):                                                  # drop specks
    import scipy.sparse as sp; from scipy.sparse.csgraph import connected_components as cc
    g = sp.coo_matrix((np.ones(len(f) * 2), (np.r_[f[:, 0], f[:, 1]], np.r_[f[:, 1], f[:, 2]])), shape=(len(v),) * 2); k, l = cc(g, False); n = np.bincount(l[f[:, 0]], minlength=k); ok = n > keep * len(f); f = f[ok[l[f[:, 0]]]]
    u, inv = np.unique(f, return_inverse=True); return v[u], inv.reshape(-1, 3)
def grad(fn, p, e):
    g = np.empty_like(p)
    for i in range(3): o = np.zeros(3, F); o[i] = e; g[:, i] = fn(p + o) - fn(p - o)
    return g / np.maximum(ln(g), 1e-9)[:, None]
def normals(v, f):
    n = np.zeros_like(v); t = np.cross(v[f[:, 1]] - v[f[:, 0]], v[f[:, 2]] - v[f[:, 0]])
    for i in range(3): np.add.at(n, f[:, i], t)
    return n / np.maximum(ln(n), 1e-12)[:, None]

# ---------- skin weights ----------
def weights(p, part, s=0):
    W = np.zeros((len(p), len(BONES)), F); y = p[:, 1]
    if part in ('head', 'helmet', 'pads'):
        k = S(1.535, 1.612, y) if part == 'head' else np.ones(len(p), F); c = S(1.555, 1.50, y); W[:, B['head']] = k; W[:, B['neck']] = (1 - k) * (1 - c); W[:, B['chest']] = (1 - k) * c; return W
    if part == 'glove':
        h = to_hand(p, s); L = 'L' if s > 0 else 'R'; fp = S(-.008, .008, (h - F_P.astype(F)) @ np.array([0, 1, .25], F)); fm = S(-.007, .007, (h - F_M.astype(F)) @ np.array([0, np.cos(1.5 * CURL0), np.sin(1.5 * CURL0)], F)) * (h[:, 1] > .06)
        near_f = np.minimum.reduce([cone(h, [x, .086, 0], np.array([x, .086, 0]) + .05 * np.array([0, np.cos(CURL0), np.sin(CURL0)]), .01, .01) for x in FX]); th = cone(h, T_P, T_P + [-.028, .052, .024], .013, .010); t = S(.004, -.003, th - np.minimum(near_f, box(h, [0, .046, -.002], [.041, .049, .0145], .013))) * S(0, .012, (h - T_P.astype(F)) @ unit([-.6, .7, .3]).astype(F))
        fp = fp * (1 - t); fm = fm * (1 - t); W[:, B['thumb' + L]] = t; W[:, B['finM' + L]] = fm * fp; W[:, B['finP' + L]] = fp * (1 - fm); W[:, B['hand' + L]] = 1 - t - fp; return W
    if part == 'boot':
        b = to_boot(p, s); L = 'L' if s > 0 else 'R'; k = S(.085, .175, b[:, 1] - .15 * b[:, 2]); W[:, B['shin' + L]] = k; W[:, B['foot' + L]] = 1 - k; return W
    belly = S(1.00, 1.10, y); chest = S(1.10, 1.22, y); neck = S(1.50, 1.560, y) * S(.09, .072, np.abs(p[:, 0]))
    base = {B['pelvis']: 1 - belly, B['belly']: belly * (1 - chest), B['chest']: chest * (1 - neck), B['neck']: neck}
    left = np.ones(len(p), F); dt = d_torso(p)
    for sg, L in ((1, 'L'), (-1, 'R')):
        sd = S(-.018, .018, p[:, 0] * sg)
        if part != 'vest':                                                    # leg chain
            t = (p - side(HIP, sg).astype(F)) @ side(THIGH_D, sg).astype(F); a = S(-.035, .115, t) * sd * S(1.05, .98, y) * S(.30, .25, p[:, 0] * sg); k = (p - side(KNEE, sg).astype(F)); ku = k @ unit(side(THIGH_D, sg) - [0, 1, 0]).astype(F)
            kn = S(-.055, .055, ku) * (t > .2); hh = 4 * a * (1 - a) * .55 * (1 - kn); kh = 4 * kn * (1 - kn) * .6; th = a * (1 - kn)
            for n, w in (('hipH', hh * a), ('thigh', th * (1 - hh) * (1 - kh)), ('kneeH', kh * a), ('shin', a * kn * (1 - kh))): W[:, B[n + L]] += w * 1.0
            left = left - (hh * a + th * (1 - hh) * (1 - kh) + kh * a + a * kn * (1 - kh))
        # arm chain (the vest only follows the shoulder girdle)
        ds = np.minimum(d_uarm(p, sg), d_farm(p, sg)); r = p - side(SHO, sg).astype(F); t = r @ side(UARM_D, sg).astype(F); near = S(-.028, .030, dt - ds) * (p[:, 0] * sg > .05) * S(.09, .05, ds)
        cl = S(.07, .165, p[:, 0] * sg) * S(1.33, 1.43, y)
        if part == 'vest': W[:, B['clav' + L]] += .8 * cl; left = left - .8 * cl; continue
        a = near * S(-.035, .075, t); e = p - side(ELB, sg).astype(F); eu = e @ unit(side(UARM_D + FARM_D, sg)).astype(F); el = S(-.042, .042, eu) * (t > .12); hh = 4 * a * (1 - a) * .55 * (1 - el); eh = 4 * el * (1 - el) * .6; tw = S(.06, .24, e @ side(FARM_D, sg).astype(F)) * el
        cw = cl * (1 - a); vals = (('clav', cw), ('shoH', hh * a), ('uarm', a * (1 - el) * (1 - hh) * (1 - eh)), ('elbH', eh * a), ('farm', a * el * (1 - eh) * (1 - tw)), ('farmT', a * el * (1 - eh) * tw))
        for n, w in vals: W[:, B[n + L]] += w; left = left - w
    left = np.clip(left, 0, 1)
    for i, w in base.items(): W[:, i] += w * left
    return W / np.maximum(W.sum(1, keepdims=True), 1e-6)

# ---------- colours (sRGB 0..1) and roughness ----------
def rgb(h): return np.array([(h >> 16) & 255, (h >> 8) & 255, h & 255], F) / 255
def mix(a, b, k): return a * (1 - k[:, None]) + b * k[:, None]
vest_img = cv2.cvtColor(cv2.imread(os.path.join(ROOT, 'src/vest_texture.jpg')), cv2.COLOR_BGR2RGB).astype(F) / 255
face_img = cv2.cvtColor(cv2.imread(os.path.join(ROOT, 'src/face_texture.jpg')), cv2.COLOR_BGR2RGB).astype(F) / 255
def sample(img, u, v, wrap):                                                 # bilinear; u in turns when wrap, else pixels
    h, w = img.shape[:2]; x = np.mod(u, 1) * w - .5 if wrap else np.clip(u - .5, 0, w - 1.001); y = np.clip(v * h - .5 if wrap else v - .5, 0, h - 1.001)
    i, j = np.floor(x).astype(int), np.floor(y).astype(int); a, b = (x - i)[:, None], (y - j)[:, None]; g = lambda m, n: img[np.minimum(n, h - 1), m % w]
    return ((g(i, j) * (1 - a) + g(i + 1, j) * a) * (1 - b) + (g(i, j + 1) * (1 - a) + g(i + 1, j + 1) * a) * b).astype(F)
SKIN = rgb(0xcb8a76)
def paint(p, n, part, s):
    N = len(p); y = p[:, 1]
    if part == 'suit':
        c = np.tile(rgb(0x17191c), (N, 1)); q = mirror(p); e = (q - ELB.astype(F)) @ FARM_D.astype(F); arm = d_farm(q, 1) < .02
        c = mix(c, rgb(0x2b5a72), S(.034, .036, e) * arm); k = q - KNEE.astype(F); c = mix(c, rgb(0x23282d), S(.075, .066, np.sqrt(k[:, 0] ** 2 + (k[:, 1] * .75) ** 2)) * (k[:, 2] > 0) * (y < .8))
        c = mix(c, rgb(0x3b4248), .8 * suit_seams(p)); return c * (.92 + .16 * noise(p * 45))[:, None], .54 + .12 * noise(p * 20)
    if part == 'vest':
        phi = np.arctan2(p[:, 0] / .19, -p[:, 2] / .145); c = sample(vest_img, .06 + .88 * np.mod(.5 - phi / np.pi, 1), np.clip(.02 + .90 * (1.56 - y) / .53, 0, .999), True); sidep = S(9, 7.6, np.abs(np.abs(np.degrees(phi)) - 90)); e = -vest_cuts(p); zipd = np.abs(p[:, 0]) + (p[:, 2] < .02)
        c = mix(c, rgb(0x0f1113), np.maximum(np.maximum(S(.0125, .0110, e), S(.0105, .0092, zipd)), sidep)); c = mix(c, rgb(0x8d9296), S(.0035, .0028, zipd)); inside = d_torso(p) < .008; c[inside] = rgb(0x0f1113)
        return c, np.where(e < .012, .75, .62)
    if part == 'shorts':
        t = shorts_axis(mirror(p), 1); c = np.tile(rgb(0x3d566d), (N, 1)); q = mirror(p); c = mix(c, rgb(0x2c3f51), .55 * S(.05, .30, t)); c = mix(c, rgb(0x223140), S(1.017, 1.019, y))
        st = np.exp(-(shorts_side(q) / .0016) ** 2) + np.exp(-((t - (HEM - .022)) / .0013) ** 2); c = mix(c, rgb(0x1f2d3a), np.clip(st, 0, 1) * .8)
        stripe = S(.0125, .0115, np.abs(shorts_side(q) - .020)) * (y < 1.0); c = mix(c, rgb(0xd8dde0), stripe * .85)
        cord = np.abs(np.abs(p[:, 0]) - .012 - .10 * (1.03 - y)) + (p[:, 2] < 0) + (y < .965) + (y > 1.03); c = mix(c, rgb(0xe6e6e0), S(.0034, .002, cord)); return c * (.93 + .14 * noise(p * 38))[:, None], np.full(N, .58)
    if part == 'head':
        h = p - HEAD0.astype(F); K = .0007; c = np.tile(SKIN, (N, 1)); f = sample(face_img, 119.5 + h[:, 0] / K, 120 - h[:, 1] / K, False)
        w = S(.10, .55, n[:, 2]) * S(.0, .03, h[:, 2]) * (np.abs(h[:, 0]) < .083) * (h[:, 1] > -.122); c = mix(c, f, w); under = S(-.085, -.11, h[:, 1]) * S(.4, -.2, n[:, 1]); c = c * (1 - .18 * under)[:, None]
        c = mix(c, rgb(0x6f5440), hair_mask(h) * (.86 + .14 * noise(p * 300))); red = np.exp(-(ln((mirror(h) - np.array([.08, -.01, -.01], F)) / np.array([.02, .04, .03], F))) ** 2); c = mix(c, rgb(0xc8745f), .35 * red); return c, .46 + .25 * hair_mask(h)
    if part == 'helmet':
        h = p - HEAD0.astype(F); inner = ell(h, [0, .038, -.012], [.0975, .1035, .1205]) < -.009; c = np.tile(rgb(0xb8141b), (N, 1)); c = mix(c, rgb(0x7d0d13), .9 * np.exp(-((h[:, 1] - helmet_edge(h) - .007) / .0016) ** 2)); c[inner] = rgb(0x111315); sc = noise(p * np.array([700, 60, 60], F)) > .93; c = c * (1 + .25 * sc)[:, None]; return c, np.where(inner, .9, .36 + .12 * noise(p * 30))
    if part == 'pads': return np.tile(rgb(0x131517), (N, 1)) * (.9 + .2 * noise(p * 80))[:, None], np.full(N, .78)
    if part == 'glove':
        h = to_hand(p, s); c = np.tile(rgb(0x121417), (N, 1)); c = mix(c, rgb(0x31383e), S(.004, .010, h[:, 2]) * S(.0, .01, h[:, 1])); c = mix(c, rgb(0x9a1a20), S(.0095, .0085, np.abs(h[:, 1] + .010)) * (h[:, 2] < -.01) * (np.abs(h[:, 0]) < .011)); return c * (.9 + .2 * noise(p * 110))[:, None], np.full(N, .66)
    if part == 'boot':
        b = to_boot(p, s); st = boot_straps(b); c = np.tile(rgb(0xe4e6e6), (N, 1)); sole = S(.030, .026, b[:, 1]); front = (np.abs(b[:, 0]) < .036) & (b[:, 2] > .012) & (b[:, 1] > .09); c = np.where(front[:, None], rgb(0xb9bfc3), c)
        toe = S(.108, .116, b[:, 2]) * (b[:, 1] < .075); c = mix(c, rgb(0x5d646a), toe); c = mix(c, rgb(0x6f777d), st); c = mix(c, rgb(0x2c3033), sole); inn = cone(b, [0, .19, -.012], [0, .32, -.014], .044, .052) < .004; c[inn] = rgb(0x3a3f44)
        lace = (np.abs(b[:, 0]) < .022) & (b[:, 2] > .02) & (st < .5) & (np.abs(np.sin((b[:, 1] - .6 * np.abs(b[:, 0])) * 170)) > .7) & (b[:, 1] > .06); c = np.where(lace[:, None], rgb(0xf4f5f4), c)
        c = c * (1 - .22 * S(.09, .03, b[:, 1]) * noise(p * 50))[:, None]; return c, .52 - .10 * st + .2 * sole

# ---------- run ----------
def main():
    t0 = time.time(); say = lambda *a: print(f'{time.time() - t0:6.1f}s', *a, flush=True); parts = []
    def add(name, fn, lo, hi, h, faces, s=0, keep=None):
        v, f = mesh(fn, lo, hi, h, faces)
        if keep is not None: k = keep(v); f = f[k[f].any(1)]; u, inv = np.unique(f, return_inverse=True); v, f = v[u], inv.reshape(-1, 3)
        parts.append(dict(name=name, fn=fn, s=s, v=v, f=f)); say(name, len(v), 'vertices', len(f), 'triangles')
    def suit_keep(v):                                                         # drop what vest, shorts, gloves, boots and head always cover
        q = mirror(v); hid = ((vest(v) < .002) & (vest_cuts(v) < -.016)) | ((shorts(v) < .005) & (shorts_axis(q, 1) < HEM - .058) & (v[:, 1] < 1.034)) | (v[:, 1] < DECK + .205) | (((q - WRI.astype(F)) @ FARM_D.astype(F) > -.012) & (q[:, 0] > .3)); return ~hid
    R = .62
    add('suit', suit, [-R, .10, -.22], [R, 1.62, .34], .0065, 5600, keep=suit_keep)
    add('vest', vest, [-.24, 1.0, -.2], [.24, 1.58, .2], .005, 2700, keep=lambda v: d_torso(v) > .004)
    add('shorts', shorts, [-.30, .68, -.2], [.30, 1.08, .28], .005, 2600)
    add('head', head, HEAD0 - [.11, .24, .14], HEAD0 + [.11, .13, .14], .0032, 3000, keep=lambda v: ~((v[:, 1] < 1.500) | (ell(v - HEAD0.astype(F), [0, .038, -.012], [.0975, .1035, .1205]) < -.017) & (v[:, 1] - HEAD0[1] - helmet_edge(v - HEAD0.astype(F)) > .012)))
    add('helmet', helmet, HEAD0 - [.12, .09, .16], HEAD0 + [.12, .17, .14], .0032, 1700)
    add('pads', pads, HEAD0 - [.12, .16, .15], HEAD0 + [.12, .14, .13], .0035, 800, keep=lambda v: v[:, 1] - HEAD0[1] < helmet_edge(v - HEAD0.astype(F)) + .012)
    gv, gf = mesh(glove, [-.085, -.045, -.05], [.06, .19, .11], .0024, 1300); say('glove', len(gv), len(gf))
    bv, bf = mesh(boot, [-.09, -.005, -.17], [.09, .33, .2], .0034, 2300); say('boot', len(bv), len(bf))
    for s in (1, -1):
        w = (WRI + gv @ np.stack([HAND_X, HAND_Y, HAND_Z])).astype(F); w[:, 0] *= s; parts.append(dict(name='glove', fn=(lambda s: lambda p, detail=False: glove(to_hand(p, s), detail))(s), s=s, v=w, f=gf if s > 0 else gf[:, ::-1]))
        w = (bv + np.array([ANKLE[0], DECK, ANKLE[2]])).astype(F); w[:, 0] *= s; parts.append(dict(name='boot', fn=(lambda s: lambda p, detail=False: boot(to_boot(p, s), detail))(s), s=s, v=w, f=bf if s > 0 else bf[:, ::-1]))
    # orientation of the hand frame may be left-handed: make every shell face outwards
    for q in parts:
        n = normals(q['v'], q['f']); g = grad(q['fn'], q['v'], .002)
        if np.einsum('ij,ij->i', n, g).mean() < 0: q['f'] = q['f'][:, ::-1]
    # unwrap: size in the atlas follows how much the part is looked at
    scale = dict(suit=.80, vest=1.35, shorts=1.0, head=2.1, helmet=1.0, pads=.8, glove=1.0, boot=1.05); at = xatlas.Atlas()
    for q in parts: at.add_mesh(q['v'] * scale[q['name']], q['f'].astype(np.uint32))
    co = xatlas.ChartOptions(); co.max_cost = 16.0; co.normal_deviation_weight = 1.0; co.max_iterations = 4; po = xatlas.PackOptions(); po.resolution = ATLAS; po.padding = 5; po.bilinear = True
    lo, hi = 50.0, 1500.0; at.generate(co, po)
    say('atlas', at.width, at.height, 'pages', at.atlas_count, 'charts', at.chart_count, 'use', round(at.utilization, 2))
    V, Nn, UV, I, SI, SW = [], [], [], [], [], []; base = 0; size = max(at.width, at.height)
    col = np.zeros((ATLAS, ATLAS, 3), F); nor = np.zeros((ATLAS, ATLAS, 3), F); nor[:] = (.5, .5, 1); rough = np.full((ATLAS, ATLAS), .6, F); cover = np.zeros((ATLAS, ATLAS), np.uint8)
    fields = [(q['fn']) for q in parts if q['name'] in ('suit', 'vest', 'shorts', 'helmet', 'head')]
    for k, q in enumerate(parts):
        vm, f, uv = at[k]; f = f.astype(np.int64); v = q['v'][vm]; n0 = normals(q['v'], q['f'])[vm]; uv = uv.astype(F) * np.array([at.width / size, at.height / size], F)
        w = weights(v, q['name'], q['s']); o = np.argsort(-w, 1)[:, :4]; ww = np.take_along_axis(w, o, 1); ww /= ww.sum(1, keepdims=True)
        # rasterize the charts: position, normal and tangent frame per texel
        P = uv[f] * ATLAS; tri = np.full((ATLAS, ATLAS), -1, np.int32)
        for i, t in enumerate(P): cv2.fillConvexPoly(tri, np.round(t * 256).astype(np.int32) - 128, int(i), shift=8)
        ys, xs = np.nonzero(tri >= 0); ti = tri[ys, xs]; A, Bb, C = P[ti, 0], P[ti, 1], P[ti, 2]; X = np.stack([xs + .5, ys + .5], 1); d0, d1, d2 = Bb - A, C - A, X - A; den = d0[:, 0] * d1[:, 1] - d1[:, 0] * d0[:, 1]; den = np.where(np.abs(den) < 1e-9, 1e-9, den)
        b1 = np.clip((d2[:, 0] * d1[:, 1] - d1[:, 0] * d2[:, 1]) / den, -.2, 1.2); b2 = np.clip((d0[:, 0] * d2[:, 1] - d2[:, 0] * d0[:, 1]) / den, -.2, 1.2); b0 = 1 - b1 - b2; fv = f[ti]
        pos = (v[fv[:, 0]] * b0[:, None] + v[fv[:, 1]] * b1[:, None] + v[fv[:, 2]] * b2[:, None]).astype(F); nn = n0[fv[:, 0]] * b0[:, None] + n0[fv[:, 1]] * b1[:, None] + n0[fv[:, 2]] * b2[:, None]; nn /= np.maximum(ln(nn), 1e-9)[:, None]
        e1, e2 = v[fv[:, 1]] - v[fv[:, 0]], v[fv[:, 2]] - v[fv[:, 0]]; T = (e1 * d1[:, 1:2] - e2 * d0[:, 1:2]) / den[:, None]; Bt = (e2 * d0[:, 0:1] - e1 * d1[:, 0:1]) / den[:, None]
        T = T - nn * np.einsum('ij,ij->i', T, nn)[:, None]; Bt = Bt - nn * np.einsum('ij,ij->i', Bt, nn)[:, None]; T /= np.maximum(ln(T), 1e-9)[:, None]; Bt /= np.maximum(ln(Bt), 1e-9)[:, None]
        hi_ = lambda x, fn=q['fn']: fn(x, True); sp = pos + nn * F(.006 if q['name'] == 'shorts' else 0)      # thin cloth: start outside, so the point lands on its own side
        for i in range(0, len(sp), 300000):
            c = sp[i:i + 300000]
            for _ in range(2): c = c - np.clip(hi_(c), -.02, .02)[:, None] * grad(q['fn'], c, .002)
            sp[i:i + 300000] = c
        G = np.concatenate([grad(hi_, sp[i:i + 300000], .0011) for i in range(0, len(sp), 300000)]); bad = np.einsum('ij,ij->i', G, nn) < .1; G[bad] = nn[bad]
        m = np.stack([np.einsum('ij,ij->i', G, T), np.einsum('ij,ij->i', G, Bt), np.einsum('ij,ij->i', G, nn)], 1); m /= np.maximum(ln(m), 1e-9)[:, None]
        # contact shading: how close the other layers and the part itself are along the normal
        ao = np.zeros(len(sp), F); tot = 0
        if q['name'] not in ('glove', 'boot'):
            for step, wt in ((.008, 1.0), (.02, .9), (.045, .8), (.09, .6)):
                x = sp + nn * step; dd = np.full(len(x), 9, F)
                for fn in fields:
                    for i in range(0, len(x), 400000): dd[i:i + 400000] = np.minimum(dd[i:i + 400000], fn(x[i:i + 400000]))
                ao += wt * np.clip(1 - np.maximum(dd, 0) / step, 0, 1); tot += wt
        else:
            for step, wt in ((.006, 1.0), (.014, .9), (.03, .7)): ao += wt * np.clip(1 - np.maximum(q['fn'](sp + nn * step), 0) / step, 0, 1); tot += wt
        shade = 1 - (.42 if q['name'] == 'head' else .72) * np.clip(ao / tot, 0, 1) ** 1.1
        c, r = paint(sp, G, q['name'], q['s']); col[ys, xs] = np.clip(c * shade[:, None], 0, 1); nor[ys, xs] = m * .5 + .5; rough[ys, xs] = r; cover[ys, xs] = 1
        V.append(v); Nn.append(n0); UV.append(uv); I.append(f + base); SI.append(o); SW.append(ww); base += len(v); say('baked', q['name'], q['s'], len(xs), 'texels')
    # bleed colours over the chart borders so mipmaps stay clean
    for _ in range(10):
        k = np.ones((3, 3), np.uint8); grow = cv2.dilate(cover, k) & ~cover & 1; w = cv2.blur(cover.astype(F), (3, 3)); idx = grow > 0
        for im in (col, nor): b = cv2.blur(im * cover[..., None], (3, 3)); im[idx] = b[idx] / w[idx][:, None]
        b = cv2.blur(rough * cover, (3, 3)); rough[idx] = b[idx] / w[idx]; cover = cover | grow.astype(np.uint8)
    col[cover == 0] = (.1, .1, .1)
    V, Nn, UV, I, SI, SW = map(np.concatenate, (V, Nn, UV, I, SI, SW)); say('total', len(V), 'vertices', len(I), 'triangles')
    lo_, hi_v = V.min(0), V.max(0); qp = np.round((V - lo_) / (hi_v - lo_) * 65535).astype('<u2'); qn = np.round(Nn * 127).astype('i1'); qu = np.round(np.clip(UV, 0, 1) * 65535).astype('<u2'); qw = np.round(SW * 255).astype(int); qw[:, 0] += 255 - qw.sum(1)
    head_ = json.dumps(dict(v=len(V), t=len(I), lo=lo_.tolist(), hi=hi_v.tolist(), bones=BONES, pivot=[np.asarray(PIVOT[b], float).round(5).tolist() for b in BONES],
        bind=dict(thighD=THIGH_D.tolist(), uarmD=UARM_D.tolist(), farmD=FARM_D.tolist(), handX=HAND_X.tolist(), handY=HAND_Y.tolist(), handZ=HAND_Z.tolist(), deck=float(DECK), curl=float(CURL0)))).encode()
    head_ += b' ' * (-(len(head_) + 4) % 4)
    blob = struct.pack('<I', len(head_)) + head_ + qp.tobytes() + b'\0' * (-(len(V) * 6) % 4) + qn.tobytes() + b'\0' * (-(len(V) * 3) % 4) + qu.tobytes() + SI.astype('u1').tobytes() + np.clip(qw, 0, 255).astype('u1').tobytes() + I.astype('<u2').tobytes()
    assert len(V) < 65536; src = os.path.join(ROOT, 'src'); open(os.path.join(src, 'rider.bin'), 'wb').write(blob)
    cv2.imwrite(os.path.join(src, 'rider_color.webp'), cv2.cvtColor((col * 255 + .5).astype(np.uint8), cv2.COLOR_RGB2BGR), [cv2.IMWRITE_WEBP_QUALITY, 84])
    cv2.imwrite(os.path.join(src, 'rider_normal.webp'), cv2.cvtColor((nor * 255 + .5).astype(np.uint8), cv2.COLOR_RGB2BGR), [cv2.IMWRITE_WEBP_QUALITY, 86])
    r3 = np.zeros((ATLAS, ATLAS, 3), F); r3[..., 1] = rough; r3[..., 0] = 1; r3 = cv2.resize(r3, (ATLAS // 3, ATLAS // 3), interpolation=cv2.INTER_AREA)
    cv2.imwrite(os.path.join(src, 'rider_rough.webp'), cv2.cvtColor((r3 * 255 + .5).astype(np.uint8), cv2.COLOR_RGB2BGR), [cv2.IMWRITE_WEBP_QUALITY, 80])
    for f in ('rider.bin', 'rider_color.webp', 'rider_normal.webp', 'rider_rough.webp'): say(f, os.path.getsize(os.path.join(src, f)) // 1024, 'kB')
if __name__ == '__main__': main()
