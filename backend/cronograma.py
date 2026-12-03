"""
POST /cronograma/generar-mes-v2
PUT  /cronograma/asistencia

Genera el cronograma CASA/OFICINA de un mes para TODOS los usuarios y permite
editar el día de una persona validando las mismas reglas.

Estructura:
  - Configuración .................. constantes que gobiernan las reglas
  - Estado ......................... foto en memoria del mes (sin tocar la BD)
  - Algoritmo (funciones puras) .... planificar_semana / construir_cronograma
  - Endpoint de generación ......... lee la BD, ejecuta el algoritmo, inserta
  - Endpoint de edición ............ cambia un día puntual (permite CASA en lunes)
"""

import calendar
import os
import random
import unicodedata
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from datetime import date, timedelta
from itertools import combinations

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, sessionmaker

from database import engine
from auth import usuario_actual_opcional
from models import (
    Asistencia,
    Auditoria,
    CierreOficina,
    Festivo,
    Notificacion,
    Restriccion,
    Usuario,
)

router = APIRouter(tags=["cronograma"])
SessionLocal = sessionmaker(bind=engine)


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


# ---------------------------------------------------------------------------
# Configuración
# ---------------------------------------------------------------------------
LUNES = 0
# Valores por defecto: el frontend puede sobrescribirlos con los parámetros
# `dias_casa` y `personas_por_dia`. Si no se envían, todo funciona como antes.
CASA_POR_SEMANA = 1        # regla 5: días CASA por semana de cada persona con derecho a casa
MAX_CASA_POR_DIA = 1       # regla 7: máximo de personas en CASA el mismo día
MIN_EN_OFICINA = 1         # regla 8: siempre queda al menos 1 persona en OFICINA
HISTORIAL_SEMANAS = 4      # semanas hacia atrás que se miran para rotar días

INTENTOS_POR_SEMANA = 25   # reinicios aleatorios por semana
LIMITE_NODOS = 20_000      # tope de búsqueda (protege el tiempo de respuesta)

PESO_DIA_REPETIDO = 3.0    # penaliza repetir el mismo día de la semana (reglas 11 y 12)
PESO_PATRON_REPETIDO = 10.0  # penaliza repetir exactamente el patrón de la semana anterior
PESO_DIAS_CONSECUTIVOS = 4.0  # penaliza (sin prohibir) tener dos días CASA seguidos en la semana
RUIDO = 2.0                # aleatoriedad al ordenar candidatos (regla 10)

# Solo estas personas rotan días en casa; el resto siempre va a OFICINA.
# Se compara con el primer nombre, sin tildes ni mayúsculas ("René Pérez" -> "rene").
# Se puede cambiar sin tocar el código con la variable de entorno CASA_USUARIOS
# (por ejemplo: CASA_USUARIOS="Cristian,René,Juan,Fabian").
CASA_USUARIOS = [
    n.strip()
    for n in os.getenv("CASA_USUARIOS", "Cristian,René,Juan,Fabian").split(",")
    if n.strip()
]


def _normalizar(texto: str) -> str:
    sin_tildes = unicodedata.normalize("NFKD", texto).encode("ascii", "ignore").decode()
    return sin_tildes.strip().lower()


def _primer_nombre(nombre: str) -> str:
    partes = _normalizar(nombre).split()
    return partes[0] if partes else ""


def _elegibles_casa(usuarios) -> tuple[set[int], list[str]]:
    """Quiénes rotan días en casa (el resto siempre OFICINA) y avisos de configuración."""
    por_primer_nombre = defaultdict(list)
    for u in usuarios:
        por_primer_nombre[_primer_nombre(u.nombre)].append(u.id)
    elegibles: set[int] = set()
    avisos: list[str] = []
    for configurado in CASA_USUARIOS:
        encontrados = por_primer_nombre.get(_primer_nombre(configurado), [])
        if not encontrados:
            avisos.append(f"No se encontró ningún usuario llamado «{configurado}» para los días en casa.")
        elif len(encontrados) > 1:
            avisos.append(
                f"Hay {len(encontrados)} usuarios que empiezan por «{configurado}»; todos entran en el reparto de casa."
            )
        elegibles.update(encontrados)
    return elegibles, avisos


# ---------------------------------------------------------------------------
# Estado en memoria
# ---------------------------------------------------------------------------
@dataclass
class Estado:
    usuarios: list[int]
    prohibidos: set[tuple[int, int]]            # pares restringidos, ambos sentidos
    festivos: set[date]
    registros: dict[tuple[int, date], str]      # (usuario, fecha) -> modalidad ya existente
    capacidad_dia: int                          # personas en CASA por día
    casa_elegibles: set[int] | None = None      # quienes rotan días en casa (None = todos)
    casa_por_semana: int = CASA_POR_SEMANA      # días CASA por semana de cada persona
    lunes_casa: set[date] = field(default_factory=set)  # lunes donde SÍ se permite CASA (excepción a la regla 2)
    casa_usuario: dict[int, set[date]] = field(default_factory=lambda: defaultdict(set))
    casa_dia: dict[date, set[int]] = field(default_factory=lambda: defaultdict(set))

    def __post_init__(self):
        if self.casa_elegibles is None:
            self.casa_elegibles = set(self.usuarios)
        for (u, d), modalidad in self.registros.items():
            if modalidad == "CASA":
                self.registrar_casa(u, d)

    def registrar_casa(self, usuario_id: int, fecha: date) -> None:
        self.casa_usuario[usuario_id].add(fecha)
        self.casa_dia[fecha].add(usuario_id)


def cabe_en_dia(usuario_id, ocupantes, capacidad, prohibidos) -> bool:
    """Valida regla 7 (máx. por día) y regla 9 (restricciones) para un día concreto."""
    if len(ocupantes) >= capacidad:
        return False
    return not any((usuario_id, otro) in prohibidos for otro in ocupantes)


# ---------------------------------------------------------------------------
# Algoritmo
# ---------------------------------------------------------------------------
def _recortar_cuotas(cuotas: dict[int, int], acumulado: dict[int, int], capacidad: int) -> None:
    """
    Si la demanda de CASA supera los cupos de la semana, quita cupos de forma justa:
    primero a quien tiene más cuota y, en empate, a quien más CASA lleva acumulado.
    Así, quien se queda corto esta semana tiene prioridad la siguiente (regla 12).
    """
    while sum(cuotas.values()) > capacidad:
        activos = [u for u, c in cuotas.items() if c > 0]
        u = max(activos, key=lambda x: (cuotas[x], acumulado[x], random.random()))
        cuotas[u] -= 1


def _dfs(estado: Estado, dias_casa, orden, candidatos):
    """
    Búsqueda con retroceso: asigna a cada usuario una combinación de días CASA
    respetando cupo diario y restricciones. Devuelve (asignacion | None, agotado).
    """
    ocupacion = {d: set(estado.casa_dia.get(d, ())) for d in dias_casa}
    asignacion: dict[int, tuple[date, ...]] = {}
    nodos = 0
    agotado = False

    def buscar(i: int) -> bool:
        nonlocal nodos, agotado
        if i == len(orden):
            return True
        u = orden[i]
        for combo in candidatos[u]:
            nodos += 1
            if nodos > LIMITE_NODOS:
                agotado = True
                return False
            if not all(
                cabe_en_dia(u, ocupacion[d], estado.capacidad_dia, estado.prohibidos)
                for d in combo
            ):
                continue
            for d in combo:
                ocupacion[d].add(u)
            asignacion[u] = combo
            if buscar(i + 1):
                return True
            for d in combo:
                ocupacion[d].discard(u)
            del asignacion[u]
            if agotado:
                return False
        return False

    ok = buscar(0)
    return (dict(asignacion) if ok else None), agotado


def _resolver(estado, dias_casa, cuotas, disponibles, costo_fn):
    """Varios reinicios aleatorios del DFS; se queda con la solución de menor costo."""
    activos = [u for u, c in cuotas.items() if c > 0]
    if not activos:
        return {}

    base = {
        u: {c: costo_fn(u, c) for c in combinations(disponibles[u], cuotas[u])}
        for u in activos
    }

    mejor, mejor_costo = None, float("inf")
    for _ in range(INTENTOS_POR_SEMANA):
        orden = activos[:]
        random.shuffle(orden)
        candidatos = {
            u: sorted(base[u], key=lambda c: base[u][c] + random.uniform(0, RUIDO))
            for u in orden
        }
        solucion, agotado = _dfs(estado, dias_casa, orden, candidatos)
        if solucion is None:
            if not agotado:
                break  # el DFS es completo: sin límite alcanzado, no hay solución
            continue
        costo = sum(base[u][solucion[u]] for u in activos)
        if costo < mejor_costo:
            mejor, mejor_costo = solucion, costo

    return mejor


def planificar_semana(estado: Estado, lunes: date, dias_casa: list[date]) -> None:
    """Asigna los días CASA de una semana y actualiza el estado."""
    if not dias_casa or estado.capacidad_dia == 0:
        return

    domingo = lunes + timedelta(days=6)
    desde = lunes - timedelta(weeks=HISTORIAL_SEMANAS)
    anterior = lunes - timedelta(days=7)

    cuotas, disponibles = {}, {}
    hist, acumulado, patron_ant, wd_semana = {}, {}, {}, {}

    for u in estado.usuarios:
        if u not in estado.casa_elegibles:
            continue  # sin derecho a casa: siempre OFICINA
        fechas = estado.casa_usuario[u]
        en_semana = {d for d in fechas if lunes <= d <= domingo}

        hist[u] = Counter(d.weekday() for d in fechas if desde <= d < lunes)
        acumulado[u] = sum(hist[u].values())
        patron_ant[u] = {d.weekday() for d in fechas if anterior <= d < lunes}
        wd_semana[u] = {d.weekday() for d in en_semana}

        # Regla 13 (parte en memoria): no se pisa un registro existente
        disponibles[u] = [
            d for d in dias_casa
            if (u, d) not in estado.registros
            and cabe_en_dia(u, estado.casa_dia.get(d, ()), estado.capacidad_dia, estado.prohibidos)
        ]
        # CASA que ya tiene en la semana (p. ej. del mes anterior) cuentan para la cuota
        cuotas[u] = min(max(0, estado.casa_por_semana - len(en_semana)), len(disponibles[u]))

    capacidad = sum(
        max(0, estado.capacidad_dia - len(estado.casa_dia.get(d, ()))) for d in dias_casa
    )
    _recortar_cuotas(cuotas, acumulado, capacidad)

    def costo(u: int, combo: tuple[date, ...]) -> float:
        c = sum(PESO_DIA_REPETIDO * hist[u][d.weekday()] for d in combo)
        patron = wd_semana[u] | {d.weekday() for d in combo}
        if combo and patron == patron_ant[u]:
            c += PESO_PATRON_REPETIDO
        # Con 2 o más días CASA por semana, se prefiere separarlos (p. ej. mar y jue)
        dias = sorted(patron)
        seguidos = sum(1 for a, b in zip(dias, dias[1:]) if b - a == 1)
        c += PESO_DIAS_CONSECUTIVOS * seguidos
        return c

    # Si hay restricciones que impiden cumplir las cuotas, se baja una cuota y se reintenta.
    while True:
        solucion = _resolver(estado, dias_casa, cuotas, disponibles, costo)
        if solucion is not None:
            break
        activos = [u for u, c in cuotas.items() if c > 0]
        u = max(activos, key=lambda x: (cuotas[x], acumulado[x], random.random()))
        cuotas[u] -= 1

    for u, combo in solucion.items():
        for d in combo:
            estado.registrar_casa(u, d)


def construir_cronograma(estado, inicio, fin, nombres):
    """Recorre las semanas del mes y devuelve ([(usuario_id, fecha, modalidad)], advertencias)."""
    nuevos: list[tuple[int, date, str]] = []
    advertencias: list[str] = []

    lunes = inicio - timedelta(days=inicio.weekday())
    while lunes <= fin:
        laborales = [lunes + timedelta(days=i) for i in range(5)]
        # Reglas 3 y 4: sin fines de semana, sin festivos, y solo días del mes pedido
        dias_mes = [d for d in laborales if inicio <= d <= fin and d not in estado.festivos]
        # Regla 2: el lunes es OFICINA, salvo los lunes habilitados expresamente
        dias_casa = [
            d for d in dias_mes
            if d.weekday() != LUNES or d in estado.lunes_casa
        ]

        planificar_semana(estado, lunes, dias_casa)

        for d in dias_mes:
            for u in estado.usuarios:
                if (u, d) in estado.registros:  # regla 13
                    continue
                modalidad = "CASA" if u in estado.casa_dia.get(d, ()) else "OFICINA"
                estado.registros[(u, d)] = modalidad
                nuevos.append((u, d, modalidad))

        if dias_casa:
            completa = inicio <= lunes and lunes + timedelta(days=4) <= fin
            domingo = lunes + timedelta(days=6)
            # Si el cupo de CASA no alcanza para todos es normal que alguien quede corto:
            # se avisa una vez por semana, no una vez por persona.
            faltantes = []
            for u in estado.usuarios:
                if u not in estado.casa_elegibles:
                    continue
                total = sum(1 for d in estado.casa_usuario[u] if lunes <= d <= domingo)
                if total < estado.casa_por_semana:
                    faltantes.append((nombres[u], total))
            if faltantes:
                nota = "" if completa else " (semana parcial: se completa al generar el mes contiguo)"
                detalle = ", ".join(f"{nombre} ({total})" for nombre, total in faltantes)
                advertencias.append(
                    f"Semana del {lunes:%Y-%m-%d}: {len(faltantes)} de {len(estado.casa_elegibles)} "
                    f"personas con menos de {estado.casa_por_semana} día(s) CASA, con cupo de "
                    f"{estado.capacidad_dia} persona(s) en casa por día{nota}. {detalle}"
                )

        lunes += timedelta(days=7)

    return nuevos, advertencias


# ---------------------------------------------------------------------------
# Endpoint: generar el mes
# ---------------------------------------------------------------------------
# El frontend actual llama a /generar-mes-v2 (sin prefijo); también se publica
# /cronograma/generar-mes-v2 para quien use la ruta con prefijo.
@router.post("/cronograma/generar-mes-v2")
@router.post("/generar-mes-v2", include_in_schema=False)
def generar_mes_v2(
    mes: int,
    anio: int,
    dias_casa: int = Query(CASA_POR_SEMANA, ge=0, le=5),
    personas_por_dia: int | None = Query(None, ge=1),
    lunes_casa: list[date] | None = Query(None),   # fechas de lunes específicos con CASA habilitado
    todos_los_lunes: bool = False,                  # o todos los lunes del mes
    actor_id: int | None = None,
    db: Session = Depends(get_db),
    usuario_sesion: Usuario | None = Depends(usuario_actual_opcional),
):
    if not 1 <= mes <= 12:
        raise HTTPException(status_code=400, detail="El mes debe estar entre 1 y 12.")
    if not 2000 <= anio <= 2100:
        raise HTTPException(status_code=400, detail="Año fuera de rango.")

    # El responsable se valida antes de calcular nada
    if actor_id is not None:
        if not usuario_sesion:
            raise HTTPException(status_code=401, detail="Inicia sesión para registrar el responsable.")
        if usuario_sesion.id != actor_id:
            raise HTTPException(status_code=403, detail="El responsable no coincide con la sesión.")

    # Evita que dos peticiones simultáneas generen el mismo mes (solo PostgreSQL)
    if db.get_bind().dialect.name == "postgresql":
        db.execute(text("SELECT pg_advisory_xact_lock(:k)"), {"k": anio * 100 + mes})

    usuarios = db.query(Usuario).order_by(Usuario.id).all()
    if not usuarios:
        raise HTTPException(status_code=400, detail="No hay usuarios registrados.")
    ids = [u.id for u in usuarios]
    nombres = {u.id: u.nombre for u in usuarios}

    # Quiénes rotan días en casa (el resto siempre queda en OFICINA)
    elegibles, avisos_config = _elegibles_casa(usuarios)

    # Personas en casa por día: lo pedido, limitado para que siempre quede alguien en OFICINA
    solicitada = personas_por_dia if personas_por_dia is not None else MAX_CASA_POR_DIA
    maxima = max(0, len(ids) - MIN_EN_OFICINA)
    capacidad_dia = min(solicitada, maxima)
    if solicitada > maxima:
        avisos_config.append(
            f"Se pidieron {solicitada} personas en casa por día, pero solo caben {maxima} "
            f"para dejar al menos {MIN_EN_OFICINA} en oficina."
        )

    inicio = date(anio, mes, 1)
    fin = date(anio, mes, calendar.monthrange(anio, mes)[1])

    # Lunes en los que se permite CASA (excepción a la regla 2)
    lunes_permitidos: set[date] = set()
    if todos_los_lunes:
        dias_del_mes = [inicio + timedelta(days=i) for i in range(fin.day)]
        lunes_permitidos = {d for d in dias_del_mes if d.weekday() == LUNES}
    for d in lunes_casa or []:
        if d.weekday() != LUNES:
            raise HTTPException(status_code=400, detail=f"{d:%Y-%m-%d} no es lunes.")
        if not inicio <= d <= fin:
            raise HTTPException(status_code=400, detail=f"{d:%Y-%m-%d} no pertenece a {mes:02d}/{anio}.")
        lunes_permitidos.add(d)

    # Ventana que se carga: historial previo + semanas completas que tocan el mes
    lunes_inicial = inicio - timedelta(days=inicio.weekday())
    domingo_final = fin + timedelta(days=6 - fin.weekday())
    desde = lunes_inicial - timedelta(weeks=HISTORIAL_SEMANAS)

    dias_bloqueados = {
        f[0]
        for f in db.query(Festivo.fecha)
        .filter(Festivo.fecha >= lunes_inicial, Festivo.fecha <= domingo_final)
        .all()
    }
    cierres = db.query(CierreOficina).filter(
        CierreOficina.fecha_inicio <= domingo_final,
        CierreOficina.fecha_fin >= lunes_inicial,
    ).all()
    for cierre in cierres:
        desde_cierre = max(cierre.fecha_inicio, lunes_inicial)
        hasta_cierre = min(cierre.fecha_fin, domingo_final)
        while desde_cierre <= hasta_cierre:
            dias_bloqueados.add(desde_cierre)
            desde_cierre += timedelta(days=1)

    # Avisa si algún lunes habilitado no se puede usar
    for d in sorted(lunes_permitidos & dias_bloqueados):
        avisos_config.append(f"El lunes {d:%Y-%m-%d} es festivo o cierre de oficina; no se programa.")

    registros = {
        (u, f): m
        for u, f, m in db.query(Asistencia.usuario_id, Asistencia.fecha, Asistencia.modalidad)
        .filter(Asistencia.fecha >= desde, Asistencia.fecha <= domingo_final)
        .all()
    }

    prohibidos: set[tuple[int, int]] = set()
    for a, b in db.query(Restriccion.usuario1_id, Restriccion.usuario2_id).all():
        prohibidos.add((a, b))
        prohibidos.add((b, a))

    estado = Estado(
        usuarios=ids,
        prohibidos=prohibidos,
        festivos=dias_bloqueados,
        registros=registros,
        capacidad_dia=capacidad_dia,
        casa_elegibles=elegibles,
        casa_por_semana=dias_casa,
        lunes_casa=lunes_permitidos,
    )

    nuevos, advertencias = construir_cronograma(estado, inicio, fin, nombres)
    advertencias = avisos_config + advertencias

    db.add_all(
        Asistencia(usuario_id=u, fecha=f, modalidad=m) for u, f, m in nuevos
    )
    if nuevos:
        actor = db.query(Usuario).filter(Usuario.id == actor_id).first() if actor_id else None
        asignaciones_por_usuario: dict[int, int] = defaultdict(int)
        for usuario_id, _, _ in nuevos:
            asignaciones_por_usuario[usuario_id] += 1
        db.add_all(
            Notificacion(
                usuario_id=usuario_id,
                mensaje=f"Se generó el cronograma de {mes:02d}/{anio} con {total} asignaciones.",
            )
            for usuario_id, total in asignaciones_por_usuario.items()
        )
        db.add(
            Auditoria(
                actor_id=actor.id if actor else None,
                actor_nombre=actor.nombre if actor else "Sistema",
                accion="GENERAR",
                entidad="asistencia",
                detalle=f"Generó {len(nuevos)} asignaciones del cronograma {anio}-{mes:02d}.",
            )
        )
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=409,
            detail="Otro proceso insertó asistencias al mismo tiempo. Intenta de nuevo.",
        )

    respuesta = {
        "mensaje": "Cronograma generado",
        "mes": mes,
        "anio": anio,
        "registros_creados": len(nuevos),
        "dias_casa_por_persona": dias_casa,
        "personas_en_casa_por_dia": capacidad_dia,
        "usuarios_con_casa": sorted(nombres[i] for i in elegibles),
        "lunes_con_casa": sorted(d.isoformat() for d in lunes_permitidos),
    }
    if advertencias:
        respuesta["advertencias"] = advertencias
    return respuesta


# ---------------------------------------------------------------------------
# Endpoint: editar un día
# ---------------------------------------------------------------------------
@router.put("/cronograma/asistencia")
def editar_asistencia(
    usuario_id: int,
    fecha: date,
    modalidad: str,
    dias_casa: int = Query(CASA_POR_SEMANA, ge=0, le=5),
    personas_por_dia: int | None = Query(None, ge=1),
    actor_id: int | None = None,
    db: Session = Depends(get_db),
    usuario_sesion: Usuario | None = Depends(usuario_actual_opcional),
):
    """
    Cambia la modalidad de una persona en un día, validando las mismas reglas.
    Aquí SÍ se puede poner CASA en lunes (excepción manual a la regla 2).
    """
    modalidad = modalidad.upper()
    if modalidad not in ("CASA", "OFICINA"):
        raise HTTPException(status_code=400, detail="La modalidad debe ser CASA u OFICINA.")
    if fecha.weekday() >= 5:  # regla 3
        raise HTTPException(status_code=400, detail="No se programan fines de semana.")

    if actor_id is not None:
        if not usuario_sesion:
            raise HTTPException(status_code=401, detail="Inicia sesión para registrar el responsable.")
        if usuario_sesion.id != actor_id:
            raise HTTPException(status_code=403, detail="El responsable no coincide con la sesión.")

    usuarios = db.query(Usuario).order_by(Usuario.id).all()
    nombres = {u.id: u.nombre for u in usuarios}
    if usuario_id not in nombres:
        raise HTTPException(status_code=404, detail="Usuario no encontrado.")

    # Regla 4: festivos y cierres de oficina
    hay_festivo = db.query(Festivo).filter(Festivo.fecha == fecha).first() is not None
    hay_cierre = db.query(CierreOficina).filter(
        CierreOficina.fecha_inicio <= fecha, CierreOficina.fecha_fin >= fecha
    ).first() is not None
    if hay_festivo or hay_cierre:
        raise HTTPException(status_code=400, detail="Ese día es festivo o la oficina está cerrada.")

    if modalidad == "CASA":
        elegibles, _ = _elegibles_casa(usuarios)
        if usuario_id not in elegibles:
            raise HTTPException(status_code=400, detail=f"{nombres[usuario_id]} no tiene derecho a días en casa.")

        # Reglas 7 y 8: cupo por día, siempre alguien en oficina
        capacidad = min(personas_por_dia or MAX_CASA_POR_DIA, max(0, len(usuarios) - MIN_EN_OFICINA))
        en_casa = {
            u for (u,) in db.query(Asistencia.usuario_id)
            .filter(
                Asistencia.fecha == fecha,
                Asistencia.modalidad == "CASA",
                Asistencia.usuario_id != usuario_id,
            )
            .all()
        }
        if len(en_casa) >= capacidad:
            raise HTTPException(
                status_code=409,
                detail=f"Ese día ya está completo (máximo {capacidad} en casa). "
                       "Pasa primero a OFICINA a quien esté en casa.",
            )

        # Regla 9: restricciones entre personas
        restringidos = set()
        for a, b in db.query(Restriccion.usuario1_id, Restriccion.usuario2_id).all():
            if a == usuario_id:
                restringidos.add(b)
            elif b == usuario_id:
                restringidos.add(a)
        conflicto = restringidos & en_casa
        if conflicto:
            raise HTTPException(
                status_code=409,
                detail="Tiene restricción con quien ya está en casa ese día: "
                       + ", ".join(nombres[c] for c in conflicto),
            )

        # Regla 5: cuota semanal de días CASA
        lunes = fecha - timedelta(days=fecha.weekday())
        en_semana = (
            db.query(Asistencia)
            .filter(
                Asistencia.usuario_id == usuario_id,
                Asistencia.modalidad == "CASA",
                Asistencia.fecha >= lunes,
                Asistencia.fecha <= lunes + timedelta(days=6),
                Asistencia.fecha != fecha,
            )
            .count()
        )
        if en_semana >= dias_casa:
            raise HTTPException(
                status_code=409,
                detail=f"{nombres[usuario_id]} ya tiene {en_semana} día(s) en casa esa semana. "
                       "Pasa primero uno a OFICINA.",
            )

    registro = (
        db.query(Asistencia)
        .filter(Asistencia.usuario_id == usuario_id, Asistencia.fecha == fecha)
        .first()
    )
    anterior = registro.modalidad if registro else None
    if registro:
        registro.modalidad = modalidad
    else:
        db.add(Asistencia(usuario_id=usuario_id, fecha=fecha, modalidad=modalidad))

    actor = db.query(Usuario).filter(Usuario.id == actor_id).first() if actor_id else None
    db.add(
        Auditoria(
            actor_id=actor.id if actor else None,
            actor_nombre=actor.nombre if actor else "Sistema",
            accion="EDITAR",
            entidad="asistencia",
            detalle=f"{nombres[usuario_id]}: {anterior or 'sin registro'} -> {modalidad} el {fecha}.",
        )
    )
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(status_code=409, detail="Otro proceso modificó este día al mismo tiempo. Intenta de nuevo.")

    return {
        "mensaje": "Asistencia actualizada",
        "usuario": nombres[usuario_id],
        "fecha": fecha.isoformat(),
        "modalidad_anterior": anterior,
        "modalidad": modalidad,
    }