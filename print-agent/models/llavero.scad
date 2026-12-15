// Placa de la primera impresión (redonda, con ojal y hueso calado) con las iniciales del pedido en relieve.
//   openscad -D 'iniciales="PEL"' -o llavero-PEL.stl llavero.scad
// Medidas: 31.6 × 40 mm; base 1.5 mm + letras 1 mm. Las letras ocupan el mismo lugar y tamaño que «CAN».
use <llavero-cuerpo.scad>

iniciales = "CAN";

base = 1.5;         // grosor de la placa (la primera impresión tenía 2)
relieve = 1;        // altura de las letras sobre la base
ancho_x = 1.05407181; // escala en X de la malla original (30 → 31.6 mm)
texto_ancho = 19.6; // ancho de 3 letras, como «CAN»
texto_alto = 6.86;
texto_centro = [0.0457, -2.426];

assert(len(iniciales) >= 1 && len(iniciales) <= 3, "iniciales: de 1 a 3 letras");

module letras() {
  // 3 letras: el mismo recuadro que «CAN». 1 o 2: misma altura y ancho natural, para no estirarlas.
  if (len(iniciales) == 3)
    resize([texto_ancho, texto_alto]) texto();
  else
    resize([0, texto_alto], auto = [true, false]) texto();
}

module texto() {
  text(iniciales, size = 9, halign = "center", valign = "center", font = "Liberation Sans:style=Bold");
}

translate([0, 0, base / 2]) scale([ancho_x, 1, base / 5]) cuerpo();
translate([texto_centro[0], texto_centro[1], base - 0.01]) linear_extrude(relieve + 0.01) letras();
