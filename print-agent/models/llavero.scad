// Llavero 48 × 20 × 4.2 mm con iniciales en relieve. Parámetro: iniciales (1 a 3 letras, mayúsculas).
//   openscad -D 'iniciales="AB"' -o llavero-AB.stl llavero.scad
iniciales = "AB";

largo = 48;
ancho = 20;
base = 3;          // grosor de la placa
relieve = 1.2;     // altura de las letras (4.2 en total)
radio = 3;         // esquinas redondeadas
ojal_d = 5;        // agujero para la argolla

assert(len(iniciales) >= 1 && len(iniciales) <= 3, "iniciales: de 1 a 3 letras");

module placa() {
  difference() {
    hull() for (x = [radio, largo - radio], y = [radio, ancho - radio])
      translate([x, y, 0]) cylinder(r = radio, h = base, $fn = 32);
    translate([ancho / 2 - 1, ancho / 2, -1]) cylinder(d = ojal_d, h = base + 2, $fn = 32);
  }
}

placa();
translate([ancho + (largo - ancho) / 2 - 1, ancho / 2, base])
  linear_extrude(relieve)
    text(iniciales, size = 10, halign = "center", valign = "center", font = "Liberation Sans:style=Bold");
