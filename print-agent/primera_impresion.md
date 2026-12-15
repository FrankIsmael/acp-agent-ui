# Primera impresión (CAN)

Placa CAN, base de 2 mm, filamento negro de la ranura 4 del AMS. Terminó sin error.

| Fase | Tiempo |
|---|---|
| Preparación (calentar, referenciar, purgar, nivelar) | 6 min 56 s |
| Impresión | 3 min 45 s |
| Total | 10 min 41 s |

La impresora niveló aunque el comando pedía no nivelar: el G-code de arranque del archivo gana sobre esa orden. La velocidad se puso a mano en la capa 2; el reporte fue `spd_lvl` 2 (estándar: 1 silencio, 2 estándar, 3 sport, 4 ludicrous). El agente ahora manda sport con `print_speed` `3` al llegar a la capa 1, y eso no se ha vuelto a imprimir.

Bambu Studio estima 3 min 13 s el mismo modelo en modo demo (arranque recortado, capas de 0.28 mm, primera capa en 0.2) y 9 min 50 s sin demo. Esas dos cifras no salen de una impresión.

Antes de la siguiente impresión, retira la pieza. El agente no comprueba que la placa esté libre.
