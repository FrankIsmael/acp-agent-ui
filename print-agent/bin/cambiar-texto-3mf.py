#!/usr/bin/env python3
"""Cambia el texto de un .3mf de Bambu Studio que lleva un volumen de texto (text_shape).

uso: cambiar-texto-3mf.py <entrada.3mf> <texto> <salida.3mf> [--extruder N] [--ancho-max MM]

Bambu Studio guarda el texto como malla ya generada (3D/Objects/*.model) y deja la cadena en
Metadata/model_settings.config (<text_info text="...">). Cambiar sólo la cadena NO cambia lo que se
imprime (el CLI no regenera la malla), así que aquí se regenera la malla con OpenSCAD (text() con la
misma fuente/tamaño/grosor del text_info) y se sustituye la del volumen. Necesita `openscad`.
"""
import argparse, os, re, subprocess, sys, tempfile, zipfile

ap = argparse.ArgumentParser()
ap.add_argument('entrada'); ap.add_argument('texto'); ap.add_argument('salida')
ap.add_argument('--extruder', type=int, help='filamento (extruder) del texto; por defecto el que ya tiene')
ap.add_argument('--ancho-max', type=float, default=28.0, help='si el texto sale más ancho (mm), se reduce a este ancho')
a = ap.parse_args()
if not re.fullmatch(r'[0-9A-Za-z \-+]{1,20}', a.texto): sys.exit('texto inválido')

zin = zipfile.ZipFile(a.entrada)
cfg = zin.read('Metadata/model_settings.config').decode()
ti = re.search(r'<text_info text="[^"]*"([^>]*?)/>', cfg)
if not ti: sys.exit('el .3mf no tiene volumen de texto (text_info)')
attrs = dict(re.findall(r'(\w+)="([^"]*)"', ti.group(0)))
size, thick = float(attrs['font_size']), float(attrs['thickness'])
font = attrs['font_name'] + (':style=Bold' if attrs.get('bold') == '1' else '')

# el volumen de texto = la <part> con text_info; su objeto en 3dmodel.model es el 2.º componente (mismo orden que los volúmenes)
parts = re.findall(r'<part id="(\d+)"', cfg)
idx = [i for i, p in enumerate(re.findall(r'<part .*?</part>', cfg, re.S)) if '<text_info' in p][0]
obj_id = str(idx + 1)

def stl(txt, s):
    scad = f'linear_extrude(height={thick}) text("{txt}", size={s}, font="{font}", halign="center", valign="center");'
    with tempfile.TemporaryDirectory() as d:
        open(d + '/t.scad', 'w').write(scad)
        subprocess.run(['openscad', '-o', d + '/t.stl', d + '/t.scad'], check=True, capture_output=True)
        return open(d + '/t.stl').read()

def tris(text):
    v = [tuple(map(float, m)) for m in re.findall(r'vertex\s+(\S+)\s+(\S+)\s+(\S+)', text)]
    return v

# font_size de Bambu es la altura de la fuente; OpenSCAD size = altura de mayúscula (≈ font_size)
v = tris(stl(a.texto, size))
xs = [p[0] for p in v]
ancho = max(xs) - min(xs)
if ancho > a.ancho_max:
    v = tris(stl(a.texto, size * a.ancho_max / ancho))
    xs = [p[0] for p in v]; ancho = max(xs) - min(xs)
z0 = -0.015  # el texto original arranca ligeramente bajo la base para fundirse con ella
index, verts, faces = {}, [], []
for i in range(0, len(v), 3):
    f = []
    for p in v[i:i + 3]:
        k = (round(p[0], 5), round(p[1], 5), round(p[2] + z0, 5))
        if k not in index: index[k] = len(verts); verts.append(k)
        f.append(index[k])
    faces.append(f)
mesh = '   <mesh>\n    <vertices>\n' + ''.join(f'     <vertex x="{x}" y="{y}" z="{z}"/>\n' for x, y, z in verts) \
    + '    </vertices>\n    <triangles>\n' + ''.join(f'     <triangle v1="{f[0]}" v2="{f[1]}" v3="{f[2]}"/>\n' for f in faces) \
    + '    </triangles>\n   </mesh>\n'

zout = zipfile.ZipFile(a.salida, 'w', zipfile.ZIP_DEFLATED)
for it in zin.infolist():
    d = zin.read(it.filename)
    if it.filename.startswith('3D/Objects/') and it.filename.endswith('.model'):
        s = d.decode()
        pat = re.compile(r'(<object id="%s"[^>]*>\n)\s*<mesh>.*?</mesh>\n' % obj_id, re.S)
        if pat.search(s): s = pat.sub(lambda m: m.group(1) + mesh, s, count=1); d = s.encode()
    elif it.filename == 'Metadata/model_settings.config':
        s = cfg.replace(ti.group(0), ti.group(0).replace(f'text="{attrs["text"]}"', f'text="{a.texto}"', 1))
        s = re.sub(r'(<part id="%s".*?<mesh_stat face_count=")\d+' % parts[idx], lambda m: m.group(1) + str(len(faces)), s, count=1, flags=re.S)
        if a.extruder:
            s = re.sub(r'(<part id="%s".*?<metadata key="extruder" value=")\d+' % parts[idx], lambda m: m.group(1) + str(a.extruder), s, count=1, flags=re.S)
        d = s.encode()
    zout.writestr(it, d)
zout.close()
print(f'texto "{attrs["text"]}" -> "{a.texto}", {len(faces)} triángulos, ancho {ancho:.1f} mm, fuente {font} {size:.2f}')
