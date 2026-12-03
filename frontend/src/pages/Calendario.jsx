import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { API_URL, apiFetch } from "../config";
import Exportaciones from "../components/Exportaciones";
import FiltroPersonas from "../components/FiltroPersonas";
import { useFiltroPersonas } from "../hooks/useFiltroPersonas";

import FullCalendar from "@fullcalendar/react";
import dayGridPlugin from "@fullcalendar/daygrid";
import esLocale from "@fullcalendar/core/locales/es";

const MODALIDADES = {
  CASA: { etiqueta: "Casa", clase: "evento--casa" },
  OFICINA: { etiqueta: "Oficina", clase: "evento--oficina" },
  reemplazo: { etiqueta: "Reemplazo", clase: "evento--reemplazo" },
};

// "2026-10-20" o "2026-10-20T00:00:00" -> "2026-10-20" (sin desfase de zona horaria)
const claveFecha = (valor) => String(valor).slice(0, 10);

// Date local -> "YYYY-MM-DD"
const claveDesdeDate = (fecha) =>
  [
    fecha.getFullYear(),
    String(fecha.getMonth() + 1).padStart(2, "0"),
    String(fecha.getDate()).padStart(2, "0"),
  ].join("-");

const ACTIVIDADES = [
  { id: "whatsapp", etiqueta: "WhatsApp" },
  { id: "correo", etiqueta: "Correo" },
  { id: "sitio", etiqueta: "Soporte Sitio" },
  { id: "internet", etiqueta: "Test Internet" },
  { id: "app", etiqueta: "Test App" },
  { id: "casos", etiqueta: "Reporte casos" },
  { id: "salas", etiqueta: "Salas" },
  { id: "inventario", etiqueta: "Inventario" },
];

const CARGOS = ["Integrante Mesa de Servicios ", "Soporte Nivel 2", "Reemplazo", "Otros"];
const HORARIOS = ["7:00 am - 4:30 pm", "8:00 am - 5:30 pm", "8:30 am - 6:00 pm", "7:30 am - 5:00 pm"];
const ALMUERZOS = ["12:00 pm - 1:00 pm", "1:00 pm - 2:00 pm"];

const FILA_VACIA = { cargo: "", actividades: {}, extra: "", horario: "", almuerzo: "", estado: "", hasta: "" };

const ESTADOS = [
  { id: "", etiqueta: "Disponible" },
  { id: "vacaciones", etiqueta: "Vacaciones" },
  { id: "ausente", etiqueta: "Ausente" },
];

// "2026-11-24" -> "24 Nov"
const fechaCorta = (clave) => {
  const [a, m, d] = String(clave).split("-").map(Number);
  if (!a || !m || !d) return "";
  const mes = new Date(a, m - 1, d)
    .toLocaleDateString("es-CO", { month: "short" })
    .replace(".", "");
  return `${d} ${mes.charAt(0).toUpperCase()}${mes.slice(1)}`;
};

const textoAusencia = (fila) => {
  const base = fila.estado === "vacaciones" ? "Vacaciones" : "Ausente";
  return fila.hasta ? `${base} hasta el ${fechaCorta(fila.hasta)}` : base;
};

// 9 nov y 15 nov -> "9 al 15 de noviembre"; si cambia de mes -> "30 de noviembre al 6 de diciembre"
const etiquetaSemana = (inicio, fin) => {
  const conMes = (d) => d.toLocaleDateString("es-CO", { day: "numeric", month: "long" });
  return inicio.getMonth() === fin.getMonth()
    ? `${inicio.getDate()} al ${conMes(fin)}`
    : `${conMes(inicio)} al ${conMes(fin)}`;
};

const TEXTO_ESTADO = {
  cargando: "Cargando horario…",
  guardando: "Guardando…",
  guardado: "Guardado · lo ven todos",
  heredado: "Mostrando el horario de la última semana guardada. Edítalo para guardarlo en esta semana.",
};

// Cuadro de texto que se ajusta en varias líneas y crece según el contenido.
function CampoTexto({ valor, vacio, etiqueta, deshabilitado, onChange, inputRef, onKeyDown }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [valor]);
  return (
    <textarea
      ref={(el) => {
        ref.current = el;
        if (inputRef) inputRef(el);
      }}
      rows={1}
      className="horario__campo horario__texto"
      value={valor}
      placeholder={vacio}
      aria-label={etiqueta}
      disabled={deshabilitado}
      onKeyDown={onKeyDown}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

// Una actividad extra por cuadro. Se guarda como texto separado por saltos de línea.
function ListaActividades({ valor, nombre, deshabilitado, onChange }) {
  const items = valor ? valor.split("\n") : [""];
  const campos = useRef([]);
  const enfocar = useRef(null);

  // Al crear un cuadro nuevo, lleva el cursor a él.
  useLayoutEffect(() => {
    if (enfocar.current !== null) {
      campos.current[enfocar.current]?.focus();
      enfocar.current = null;
    }
  }, [valor]);

  const emitir = (lista) => onChange(lista.join("\n"));

  const cambiar = (i, texto) => {
    const lista = [...items];
    lista[i] = texto.replace(/\n/g, " ");
    emitir(lista);
  };

  const agregarDespues = (i) => {
    const lista = [...items];
    lista.splice(i + 1, 0, "");
    enfocar.current = i + 1;
    emitir(lista);
  };

  const quitar = (i) => {
    const lista = items.filter((_, idx) => idx !== i);
    emitir(lista.length ? lista : [""]);
  };

  return (
  <div className="horario__lista">
    {items.map((texto, i) => {
      const esUltimo = i === items.length - 1;
      return (
        <div key={i} className="horario__item">
          <CampoTexto
            valor={texto}
            vacio=""
            etiqueta={`Actividad extra ${i + 1} de ${nombre}`}
            deshabilitado={deshabilitado}
            inputRef={(el) => { campos.current[i] = el; }}
            onChange={(t) => cambiar(i, t)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                if (texto.trim()) agregarDespues(i);
              } else if (e.key === "Backspace" && texto === "" && items.length > 1) {
                e.preventDefault();
                enfocar.current = Math.max(0, i - 1);
                quitar(i);
              }
            }}
          />
          {!deshabilitado && items.length > 1 && (
            <button
              type="button"
              className="horario__quitar"
              aria-label={`Quitar actividad ${i + 1} de ${nombre}`}
              onClick={() => quitar(i)}
            >
              ×
            </button>
          )}
          {!deshabilitado && esUltimo && (
            <button
              type="button"
              className="horario__agregar"
              aria-label={`Agregar otra actividad a ${nombre}`}
              onClick={() => agregarDespues(i)}
            >
              +
            </button>
          )}
        </div>
      );
    })}
  </div>
);
}

// Lista desplegable; conserva un valor guardado antes aunque ya no esté entre las opciones.
function CampoLista({ valor, opciones, vacio, etiqueta, deshabilitado, onChange }) {
  const lista = valor && !opciones.includes(valor) ? [...opciones, valor] : opciones;
  return (
    <select
      className="horario__campo"
      value={valor}
      title={valor || undefined}
      aria-label={etiqueta}
      disabled={deshabilitado}
      onChange={(e) => onChange(e.target.value)}
    >
      <option value="">{vacio}</option>
      {lista.map((opcion) => (
        <option key={opcion} value={opcion}>{opcion}</option>
      ))}
    </select>
  );
}

// Horario de actividades de la semana visible (solo aparece en la vista Semana).
function HorarioSemanal({ semana, personas, datos, editable, estado, mensaje, onCambiar }) {
  return (
    <section className="horario" aria-labelledby="titulo-horario">
      <div className="horario__encabezado">
        <h2 id="titulo-horario" className="horario__titulo">Horario semanal de actividades</h2>
        <span className="horario__semana">Semana del {semana.etiqueta}</span>
      </div>

      {!editable && (
        <p className="horario__nota">Solo los líderes y administradores pueden editar este horario.</p>
      )}
      <p
        className={`horario__estado horario__estado--${estado}`}
        role={estado === "error" ? "alert" : "status"}
      >
        {estado === "error" ? mensaje : TEXTO_ESTADO[estado]}
      </p>

      {personas.length === 0 ? (
        <p className="horario__nota">Selecciona al menos una persona en el filtro para ver su horario.</p>
      ) : (
        <div className="horario__caja">
          <table className="horario__tabla">
            <colgroup>
              <col style={{ width: "11.6%" }} />
              <col style={{ width: "9%" }} />
              {ACTIVIDADES.map((a) => (
                <col key={a.id} style={{ width: "5.6%" }} />
              ))}
              <col style={{ width: "9.4%" }} />
              <col style={{ width: "12.6%" }} />
              <col style={{ width: "12.6%" }} />
            </colgroup>
            <thead>
              <tr>
                <th rowSpan={2}>Cargo</th>
                <th rowSpan={2}>Responsable</th>
                <th colSpan={ACTIVIDADES.length}>Actividad</th>
                <th rowSpan={2}>Actividades</th>
                <th rowSpan={2}>Horario</th>
                <th rowSpan={2}>Almuerzo</th>
              </tr>
              <tr>
                {ACTIVIDADES.map((a) => (
                  <th key={a.id} className="horario__act">{a.etiqueta}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {personas.map((nombre) => {
                const fila = { ...FILA_VACIA, ...(datos[nombre] || {}) };
                return (
                  <tr key={nombre}>
                    <td>
                      <CampoLista
                        valor={fila.cargo}
                        opciones={CARGOS}
                        vacio="Cargo"
                        etiqueta={`Cargo de ${nombre}`}
                        deshabilitado={!editable}
                        onChange={(valor) => onCambiar(nombre, { cargo: valor })}
                      />
                    </td>
                    <th scope="row" className="horario__persona">
                      {nombre}
                      {editable && (
                        <div className="horario__ausencia-ctrl">
                          <select
                            className="horario__campo"
                            value={fila.estado}
                            aria-label={`Estado de ${nombre}`}
                            onChange={(e) =>
                              onCambiar(nombre, {
                                estado: e.target.value,
                                hasta: e.target.value ? fila.hasta : "",
                              })
                            }
                          >
                            {ESTADOS.map((s) => (
                              <option key={s.id} value={s.id}>{s.etiqueta}</option>
                            ))}
                          </select>
                          {fila.estado && (
                            <input
                              type="date"
                              className="horario__campo"
                              value={fila.hasta}
                              aria-label={`Hasta cuándo, ${nombre}`}
                              onChange={(e) => onCambiar(nombre, { hasta: e.target.value })}
                            />
                          )}
                        </div>
                      )}
                    </th>
                    {fila.estado ? (
                      <td
                        colSpan={ACTIVIDADES.length}
                        className={`horario__ausencia horario__ausencia--${fila.estado}`}
                      >
                        {textoAusencia(fila)}
                      </td>
                    ) : (
                      ACTIVIDADES.map((a) => (
                        <td key={a.id} className="horario__check">
                          <input
                            type="checkbox"
                            className={editable ? "" : "horario__solo-lectura"}
                            checked={Boolean(fila.actividades[a.id])}
                            aria-label={`${nombre}: ${a.etiqueta}`}
                            aria-readonly={!editable}
                            tabIndex={editable ? 0 : -1}
                            onChange={(e) => {
                              if (!editable) return;
                              onCambiar(nombre, { actividades: { ...fila.actividades, [a.id]: e.target.checked } });
                            }}
                          />
                        </td>
                      ))
                    )}
                    <td>
                      <ListaActividades
                        valor={fila.extra}
                        nombre={nombre}
                        deshabilitado={!editable}
                        onChange={(valor) => onCambiar(nombre, { extra: valor })}
                      />
                    </td>
                    <td>
                      <CampoLista
                        valor={fila.horario}
                        opciones={HORARIOS}
                        vacio="Horario"
                        etiqueta={`Horario de ${nombre}`}
                        deshabilitado={!editable}
                        onChange={(valor) => onCambiar(nombre, { horario: valor })}
                      />
                    </td>
                    <td>
                      <CampoLista
                        valor={fila.almuerzo}
                        opciones={ALMUERZOS}
                        vacio="Almuerzo"
                        etiqueta={`Almuerzo de ${nombre}`}
                        deshabilitado={!editable}
                        onChange={(valor) => onCambiar(nombre, { almuerzo: valor })}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function Calendario() {
  const [asistencias, setAsistencias] = useState([]);
  const [festivos, setFestivos] = useState([]);
  const [cierres, setCierres] = useState([]);
  const [reemplazos, setReemplazos] = useState([]);
  const [cargando, setCargando] = useState(true);
  const [error, setError] = useState(null);
  const [anioVisible, setAnioVisible] = useState(new Date().getFullYear());
  // Semana visible (solo en la vista Semana) y horario de actividades guardado en este navegador.
  const [semana, setSemana] = useState(null);
  // Horario de la semana visible: se guarda en el servidor y lo ven todos.
  const [datosHorario, setDatosHorario] = useState({});
  const [estadoHorario, setEstadoHorario] = useState("cargando");
  const [mensajeHorario, setMensajeHorario] = useState("");
  const temporizadorHorario = useRef(null);
  const pendienteHorario = useRef(null);
  const sesion = useMemo(() => {
    try {
      return JSON.parse(localStorage.getItem("usuario") || "null");
    } catch {
      return null;
    }
  }, []);
  const esLider = ["ADMIN", "LIDER"].includes(String(sesion?.rol || "").toUpperCase());

  const guardarHorario = async (clave, datos) => {
    try {
      const res = await apiFetch(`/horario-semanal/${clave}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filas: datos }),
      });
      const cuerpo = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(cuerpo?.detail || "No se pudo guardar el horario.");
      setEstadoHorario("guardado");
    } catch (e) {
      setMensajeHorario(e.message);
      setEstadoHorario("error");
    }
  };

  // Envía de inmediato lo que esté pendiente (al cambiar de semana o salir de la página).
  const vaciarPendienteHorario = () => {
    clearTimeout(temporizadorHorario.current);
    const pendiente = pendienteHorario.current;
    pendienteHorario.current = null;
    if (pendiente) guardarHorario(pendiente.clave, pendiente.datos);
  };

  useEffect(() => () => vaciarPendienteHorario(), []);

  // Carga el horario de la semana que se está viendo.
  useEffect(() => {
    if (!semana) return undefined;
    vaciarPendienteHorario();
    const controlador = new AbortController();
    setEstadoHorario("cargando");

    (async () => {
      try {
        const res = await apiFetch(`/horario-semanal/${semana.clave}`, { signal: controlador.signal });
        const cuerpo = await res.json();
        if (!res.ok) throw new Error(cuerpo?.detail || "No se pudo cargar el horario.");
        setDatosHorario(cuerpo.filas || {});
        setEstadoHorario(cuerpo.heredado ? "heredado" : "guardado");
      } catch (e) {
        if (e.name === "AbortError") return;
        setDatosHorario({});
        setMensajeHorario(e.message);
        setEstadoHorario("error");
      }
    })();

    return () => controlador.abort();
  }, [semana?.clave]);

  const actualizarFila = (nombre, cambios) => {
    if (!semana || !esLider) return;
    const fila = { ...FILA_VACIA, ...(datosHorario[nombre] || {}), ...cambios };
    const nuevos = { ...datosHorario, [nombre]: fila };
    setDatosHorario(nuevos);
    setEstadoHorario("guardando");
    pendienteHorario.current = { clave: semana.clave, datos: nuevos };
    clearTimeout(temporizadorHorario.current);
    // El texto libre espera un poco a que termines de escribir; casillas y listas se guardan casi al instante.
    temporizadorHorario.current = setTimeout(vaciarPendienteHorario, "extra" in cambios ? 700 : 100);
  };

  // ---------- Carga de datos ----------
  useEffect(() => {
    const controlador = new AbortController();

    const cargar = async () => {
      try {
        setCargando(true);
        setError(null);

        const pedir = async (ruta) => {
          const res = await apiFetch(ruta, { signal: controlador.signal });
          if (!res.ok) throw new Error(`Error en ${ruta}`);
          return res.json();
        };

        const [dAsistencias, dFestivos, dCierres, dReemplazos] = await Promise.all([
          pedir("/calendario"),
          pedir("/festivos"),
          pedir("/cierres"),
          pedir("/reemplazos/todos"),
        ]);

        setAsistencias(dAsistencias);
        setFestivos(dFestivos);
        setCierres(dCierres);
        setReemplazos(dReemplazos);
      } catch (e) {
        if (e.name !== "AbortError") {
          setError(`No se pudo cargar el calendario. Verifica que el servidor esté activo en ${API_URL}.`);
        }
      } finally {
        if (!controlador.signal.aborted) setCargando(false);
      }
    };

    cargar();
    return () => controlador.abort();
  }, []);

  // ---------- Datos derivados ----------
  const nombresUsuarios = useMemo(
    () => [...new Set(asistencias.map((a) => a.usuario))].sort((a, b) => a.localeCompare(b, "es")),
    [asistencias]
  );
  const {
    personasSeleccionadas,
    seleccionarPrincipales,
    seleccionarTodos,
    alternarPersona,
  } = useFiltroPersonas(nombresUsuarios);
  const personasVisibles = useMemo(
    () => new Set(personasSeleccionadas),
    [personasSeleccionadas]
  );

  // Filas del horario: las personas elegidas en el filtro.
  const personasHorario = useMemo(
    () => nombresUsuarios.filter((nombre) => personasVisibles.has(nombre)),
    [nombresUsuarios, personasVisibles]
  );

  const reemplazosPorFechaUsuario = useMemo(() => {
    const mapa = {};
    reemplazos.forEach((r) => {
      mapa[`${claveFecha(r.fecha)}-${r.usuario}`] = true;
    });
    return mapa;
  }, [reemplazos]);

  const clavesFestivos = useMemo(
    () => new Set(festivos.map((f) => claveFecha(f.fecha))),
    [festivos]
  );

  // ¿Hay festivos registrados en el año que se está viendo?
  const hayFestivosEnAnio = useMemo(
    () => festivos.some((f) => claveFecha(f.fecha).startsWith(`${anioVisible}-`)),
    [festivos, anioVisible]
  );

  const eventos = useMemo(() => {
    const deAsistencias = asistencias
      .filter((a) => {
        const clave = `${claveFecha(a.fecha)}-${a.usuario}`;
        return !reemplazosPorFechaUsuario[clave] && personasVisibles.has(a.usuario);
      })
      .map((a) => {
        const info = MODALIDADES[a.modalidad];
        return {
          id: `asistencia-${a.id}`,
          title: `${a.usuario} · ${info ? info.etiqueta : a.modalidad}`,
          start: claveFecha(a.fecha),
          allDay: true,
          classNames: ["evento", info ? info.clase : ""],
        };
      });

    const deFestivos = festivos.map((f) => ({
      id: `festivo-${f.id}`,
      title: f.descripcion,
      start: claveFecha(f.fecha),
      allDay: true,
      classNames: ["evento", "evento--festivo"],
    }));
    const deCierres = cierres.map((cierre) => {
      const finExclusivo = new Date(`${claveFecha(cierre.fecha_fin)}T00:00:00Z`);
      finExclusivo.setUTCDate(finExclusivo.getUTCDate() + 1);
      return {
        id: `cierre-${cierre.id}`,
        title: `Cierre: ${cierre.descripcion}`,
        start: claveFecha(cierre.fecha_inicio),
        end: finExclusivo.toISOString().slice(0, 10),
        allDay: true,
        classNames: ["evento", "evento--cierre"],
      };
    });
    const deReemplazos = reemplazos.map((r) => ({
      id: `reemplazo-${r.id}`,
      title: `🔄 ${r.suplente} reemplaza a ${r.usuario}`,
      start: claveFecha(r.fecha),
      allDay: true,
      classNames: ["evento", "evento--reemplazo"],
    }));

    // Los festivos van primero para que aparezcan arriba en cada día
    return [...deFestivos, ...deCierres, ...deAsistencias, ...deReemplazos];
  }, [asistencias, festivos, cierres, reemplazos, reemplazosPorFechaUsuario, personasVisibles]);

  const filasExportacion = useMemo(() => {
    const filas = asistencias
      .filter((a) => (
        personasVisibles.has(a.usuario) &&
        !reemplazosPorFechaUsuario[`${claveFecha(a.fecha)}-${a.usuario}`]
      ))
      .map((a) => ({
        Fecha: claveFecha(a.fecha),
        Persona: a.usuario,
        Registro: MODALIDADES[a.modalidad]?.etiqueta || a.modalidad,
      }));

    reemplazos.forEach((r) => filas.push({
      Fecha: claveFecha(r.fecha),
      Persona: r.usuario,
      Registro: `${r.suplente} reemplaza a ${r.usuario}`,
    }));

    festivos.forEach((f) => filas.push({
      Fecha: claveFecha(f.fecha),
      Persona: "",
      Registro: `Festivo: ${f.descripcion}`,
    }));
    cierres.forEach((cierre) => {
      const fin = new Date(`${claveFecha(cierre.fecha_fin)}T00:00:00Z`);
      for (const dia = new Date(`${claveFecha(cierre.fecha_inicio)}T00:00:00Z`); dia <= fin; dia.setUTCDate(dia.getUTCDate() + 1)) {
        filas.push({
          Fecha: dia.toISOString().slice(0, 10),
          Persona: "",
          Registro: `Cierre de oficina: ${cierre.descripcion}`,
        });
      }
    });

    return filas.sort((a, b) => a.Fecha.localeCompare(b.Fecha) || a.Persona.localeCompare(b.Persona, "es"));
  }, [asistencias, festivos, cierres, reemplazos, reemplazosPorFechaUsuario, personasVisibles]);

  // ---------- Render ----------
  return (
    <div className="calendario" id="reporte-exportable">
      <style>{estilos}</style>

      <header className="calendario__encabezado">
        <div>
          <h1 className="calendario__titulo">Calendario</h1>
          <p className="calendario__subtitulo">Quién trabaja desde casa y quién desde la oficina cada día.</p>
        </div>

        <div className="calendario__acciones">
          <FiltroPersonas
            usuarios={nombresUsuarios}
            seleccionados={personasSeleccionadas}
            onSeleccionarPrincipales={seleccionarPrincipales}
            onSeleccionarTodos={seleccionarTodos}
            onAlternarPersona={alternarPersona}
          />
          <Exportaciones
            nombreArchivo="calendario-asistencias"
            nombreHoja="Calendario"
            tituloPdf="Calendario de asistencias"
            filas={filasExportacion}
          />
        </div>
      </header>

      <ul className="leyenda" aria-label="Leyenda">
        <li><span className="muestra muestra--casa" /> Casa</li>
        <li><span className="muestra muestra--oficina" /> Oficina</li>
        <li><span className="muestra muestra--festivo" /> Festivo</li>
        <li><span className="muestra muestra--cierre" /> Cierre de oficina</li>
      </ul>

      {cargando && <p className="estado">Cargando calendario…</p>}

      {error && <p className="estado estado--error" role="alert">{error}</p>}

      {!cargando && !error && (
        <div className="calendario__contenedor">
          {!hayFestivosEnAnio && (
            <p className="nota">
              No hay festivos registrados en {anioVisible}. Agrégalos en la sección Festivos para verlos aquí.
            </p>
          )}

          <FullCalendar
            plugins={[dayGridPlugin]}
            initialView="dayGridMonth"
            locale={esLocale}
            events={eventos}
            headerToolbar={{
              left: "prev,next today",
              center: "title",
              right: "dayGridMonth,dayGridWeek",
            }}
            height="auto"
            views={{
              // Mes: máximo 4 eventos por día y "+N más" para el resto.
              dayGridMonth: { dayMaxEvents: 4 },
              // Semana: se muestran todos los eventos y cada día crece según su contenido.
              dayGridWeek: { dayMaxEvents: false },
            }}
            fixedWeekCount={false}
            datesSet={(arg) => {
              setAnioVisible(arg.view.currentStart.getFullYear());
              if (arg.view.type === "dayGridWeek") {
                const fin = new Date(arg.end.getFullYear(), arg.end.getMonth(), arg.end.getDate() - 1);
                const nueva = { clave: claveDesdeDate(arg.start), etiqueta: etiquetaSemana(arg.start, fin) };
                setSemana((previa) => (previa?.clave === nueva.clave ? previa : nueva));
              } else {
                setSemana(null);
              }
            }}
            dayCellClassNames={(arg) =>
              clavesFestivos.has(claveDesdeDate(arg.date)) ? ["dia-festivo"] : []
            }
          />

          {semana && (
            <HorarioSemanal
              semana={semana}
              personas={personasHorario}
              datos={datosHorario}
              editable={esLider}
              estado={estadoHorario}
              mensaje={mensajeHorario}
              onCambiar={actualizarFila}
            />
          )}
        </div>
      )}
    </div>
  );
}

const estilos = `
.calendario {
  --tinta: #1e293b;
  --tinta-suave: #64748b;
  --linea: #e2e8f0;
  --fondo: #f8fafc;
  --superficie: #ffffff;
  --casa: #0f9d7a;
  --oficina: #3b5bdb;
  --festivo: #e11d48;
  --primario: #3b5bdb;
  --remplazo: #f59e0b;

  font-family: var(--sans);
  color: var(--tinta);
  background: var(--fondo);
  padding: 32px clamp(16px, 4vw, 48px);
  min-height: 100vh;
  box-sizing: border-box;
}

.calendario__encabezado {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 20px;
  margin-bottom: 16px;
}

.calendario__titulo { margin: 0; font-size: 1.75rem; font-weight: 700; letter-spacing: -0.02em; }
.calendario__subtitulo { margin: 4px 0 0; color: var(--tinta-suave); font-size: 0.95rem; }
.calendario__acciones { display: grid; justify-items: end; gap: 10px; }

.campo {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 0.8rem;
  color: var(--tinta-suave);
}

.campo select {
  font: inherit;
  font-size: 0.95rem;
  color: var(--tinta);
  background: var(--superficie);
  border: 1px solid var(--linea);
  border-radius: 8px;
  padding: 8px 12px;
  min-width: 200px;
}
.campo select:focus-visible { outline: 2px solid var(--primario); outline-offset: 1px; }

.leyenda {
  display: flex;
  flex-wrap: wrap;
  gap: 18px;
  list-style: none;
  margin: 0 0 16px;
  padding: 0;
  font-size: 0.85rem;
  color: var(--tinta-suave);
}
.leyenda li { display: flex; align-items: center; gap: 8px; }

.muestra { width: 14px; height: 14px; border-radius: 4px; display: inline-block; }
.muestra--casa { background: var(--casa); }
.muestra--oficina { background: var(--oficina); }
.muestra--festivo { background: var(--festivo); }
.muestra--cierre { background: #7c3aed; }
.muestra--reemplazo { background: #f59e0b; }

.estado {
  background: var(--superficie);
  border: 1px solid var(--linea);
  border-radius: 12px;
  padding: 24px;
  color: var(--tinta-suave);
}
.estado--error { color: #9f1239; background: #fff1f2; border-color: #fecdd3; }

.nota {
  margin: 0 0 16px;
  padding: 10px 14px;
  font-size: 0.85rem;
  color: #92400e;
  background: #fffbeb;
  border: 1px solid #fde68a;
  border-radius: 8px;
}

.calendario__contenedor {
  background: var(--superficie);
  border: 1px solid var(--linea);
  border-radius: 12px;
  padding: 20px;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
}

/* ---- Ajustes de FullCalendar ---- */
.calendario .fc {
  --fc-border-color: var(--linea);
  --fc-today-bg-color: #fffbeb;
  --fc-button-bg-color: var(--superficie);
  --fc-button-border-color: var(--linea);
  --fc-button-text-color: var(--tinta);
  --fc-button-hover-bg-color: var(--fondo);
  --fc-button-hover-border-color: var(--linea);
  --fc-button-active-bg-color: #edf2ff;
  --fc-button-active-border-color: var(--primario);
  --fc-event-border-color: transparent;
  font-size: 0.85rem;
}

.calendario .fc .fc-toolbar-title { font-size: 1.25rem; font-weight: 700; text-transform: capitalize; }
.calendario .fc .fc-button { font-weight: 600; text-transform: capitalize; box-shadow: none; }
.calendario .fc .fc-button:focus-visible { outline: 2px solid var(--primario); outline-offset: 2px; box-shadow: none; }
.calendario .fc .fc-col-header-cell-cushion { padding: 8px 4px; color: var(--tinta-suave); font-weight: 500; text-transform: capitalize; }
.calendario .fc .fc-daygrid-day-number { padding: 6px 8px; color: var(--tinta); }

.calendario .fc .dia-festivo { background: #fff1f2; }
.calendario .fc .dia-festivo .fc-daygrid-day-number { color: var(--festivo); font-weight: 700; }

.calendario .fc .evento {
  border-radius: 6px;
  padding: 1px 6px;
  margin: 1px 4px;
  color: #fff;
  font-weight: 600;
  cursor: default;
}
.calendario .fc .evento--casa { background: var(--casa); }
.calendario .fc .evento--oficina { background: var(--oficina); }
.calendario .fc .evento--festivo { background: var(--festivo); }
.calendario .fc .evento--cierre { background: #7c3aed; border-color: #7c3aed; }
.calendario .fc .evento--reemplazo { background: #f59e0b; }

/* Vista semana: los eventos se ajustan al contenido en vez de cortarse */
.calendario .fc .fc-dayGridWeek-view .fc-daygrid-event { white-space: normal; }
.calendario .fc .fc-dayGridWeek-view .fc-event-main,
.calendario .fc .fc-dayGridWeek-view .fc-event-title {
  white-space: normal;
  overflow: visible;
  text-overflow: clip;
  overflow-wrap: anywhere;
  line-height: 1.3;
}
.calendario .fc .fc-dayGridWeek-view .evento { padding: 4px 8px; margin: 2px 4px; }

.calendario .fc .fc-more-link { color: var(--tinta-suave); font-weight: 600; }

/* ---- Horario semanal de actividades (vista Semana) ---- */
.horario { margin-top: 22px; padding-top: 18px; border-top: 1px solid var(--linea); }
.horario__encabezado { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 6px 16px; margin-bottom: 10px; }
.horario__titulo { margin: 0; font-size: 1.05rem; font-weight: 700; }
.horario__semana { color: var(--tinta-suave); font-size: 0.85rem; font-weight: 600; }
.horario__nota { margin: 0 0 10px; color: var(--tinta-suave); font-size: 0.82rem; }
.horario__caja { overflow-x: auto; border: 1px solid var(--linea); border-radius: 10px; }
.horario__tabla { width: 100%; table-layout: fixed; border-collapse: collapse; font-size: 0.78rem; }
.horario__tabla th, .horario__tabla td { padding: 6px 4px; border: 1px solid var(--linea); text-align: center; vertical-align: middle; }
.horario__tabla thead th { background: rgba(59, 91, 219, 0.28); color: var(--tinta); font-weight: 700; }
.horario__tabla th.horario__act { font-size: 0.62rem; white-space: normal; overflow-wrap: break-word; line-height: 1.2; padding: 6px 1px; }
.horario__persona { text-align: left !important; font-weight: 600; white-space: normal; overflow-wrap: anywhere; background: transparent; }
.horario__check input { width: 17px; height: 17px; margin: 0; accent-color: var(--casa); cursor: pointer; }
/* Solo lectura: las casillas se ven con todo su color (no grises) pero no se pueden cambiar */
.horario__check input.horario__solo-lectura { pointer-events: none; cursor: default; }
.horario__check input { width: 18px; height: 18px; }
.horario__campo:disabled { color: var(--tinta); -webkit-text-fill-color: var(--tinta); opacity: 1; }
select.horario__campo:disabled { appearance: none; -webkit-appearance: none; background-image: none; }
.horario__campo { width: 100%; min-width: 0; box-sizing: border-box; padding: 5px 2px; font: inherit; font-size: 0.72rem; color: var(--tinta); background: transparent; border: 1px solid transparent; border-radius: 6px; }
.horario__campo:hover:not(:disabled) { border-color: var(--linea); }
.horario__campo:focus-visible { outline: 2px solid var(--primario); outline-offset: 1px; background: var(--superficie); }
.horario__campo::placeholder { color: var(--tinta-suave); opacity: 0.7; }
.horario__estado { margin: 0 0 10px; color: var(--tinta-suave); font-size: 0.78rem; }
.horario__estado--guardado { color: var(--casa); }
.horario__estado--error { color: var(--festivo); font-weight: 600; }
.horario__texto { display: block; width: 100%; min-width: 0; resize: none; overflow: hidden; line-height: 1.3; white-space: pre-wrap; overflow-wrap: anywhere; }
select.horario__campo { min-width: 0; cursor: pointer; text-overflow: ellipsis; appearance: none; -webkit-appearance: none; padding-right: 14px; background: transparent url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='8' height='5' viewBox='0 0 8 5'%3E%3Cpath d='M0 0l4 5 4-5z' fill='%2364748b'/%3E%3C/svg%3E") no-repeat right 4px center; }
select.horario__campo:disabled { cursor: default; opacity: 1; }
.horario__campo option { color: #0f172a; background: #fff; }

/* Una actividad extra por cuadro */
.horario__lista { display: flex; flex-direction: column; gap: 4px; }
.horario__item { position: relative; display: flex; align-items: flex-start; gap: 2px; }
.horario__item .horario__campo { border-color: var(--linea); background: var(--superficie); }
.horario__item .horario__campo:disabled { background: transparent; border-color: var(--linea); }
.horario__quitar { flex: none; width: 20px; height: 24px; padding: 0; border: 0; background: transparent; color: var(--tinta-suave); font-size: 1rem; line-height: 1; cursor: pointer; border-radius: 6px; }
.horario__quitar:hover { color: var(--festivo); background: #fff1f2; }
/* Nombre + estado */
.horario__nombre { display: flex; align-items: center; gap: 4px; }
.horario__nombre > span { min-width: 0; overflow-wrap: anywhere; }
.horario__fecha { margin-top: 4px; border-color: var(--linea); background: var(--superficie); font-size: 0.68rem; font-weight: 400; }

.horario__estado-sel {
  flex: none;
  appearance: none; -webkit-appearance: none;
  font: inherit; font-size: 0.64rem; font-weight: 600;
  border: 1px solid transparent; border-radius: 999px;
  padding: 2px 16px 2px 8px;
  cursor: pointer;
  color: var(--tinta-suave);
  background: rgba(148, 163, 184, 0.14) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='8' height='5' viewBox='0 0 8 5'%3E%3Cpath d='M0 0l4 5 4-5z' fill='%2394a3b8'/%3E%3C/svg%3E") no-repeat right 6px center;
}
.horario__estado-sel:hover { border-color: var(--linea); }
.horario__estado-sel:focus-visible { outline: 2px solid var(--primario); outline-offset: 1px; }
.horario__estado-sel option { color: #0f172a; background: #fff; }

/* Disponible: solo la mini flecha */
.horario__estado-sel--vacio {
  width: 20px; padding: 2px 0; color: transparent;
  background-color: transparent; background-position: center;
}
.horario__estado-sel--vacio:hover { background-color: rgba(148, 163, 184, 0.18); }

.horario__estado-sel--vacaciones { color: #6ee7b7; background-color: rgba(15, 157, 122, 0.2); }
.horario__estado-sel--ausente { color: #fda4af; background-color: rgba(225, 29, 72, 0.2); }

/* Celda de ausencia */
.horario__ausencia--vacaciones { background: rgba(15, 157, 122, 0.12); color: #6ee7b7; box-shadow: inset 0 0 0 2px var(--casa); }
.horario__ausencia--ausente { background: rgba(225, 29, 72, 0.12); color: #fda4af; box-shadow: inset 0 0 0 2px var(--festivo); }

/* Botón + sin contorno, al lado */
.horario__item { align-items: center; }
.horario__item .horario__texto { flex: 1; min-width: 0; }
.horario__agregar {
  flex: none; width: 20px; height: 24px; padding: 0;
  border: 0; background: transparent;
  color: var(--casa); font-size: 1.1rem; font-weight: 700; line-height: 1;
  cursor: pointer; border-radius: 6px;
}
.horario__agregar:hover { background: rgba(15, 157, 122, 0.18); }

@media (max-width: 900px) {
  .horario__tabla { min-width: 820px; }
}

@media (max-width: 640px) {
  .calendario__contenedor { padding: 10px; }
  .calendario .fc .fc-toolbar { flex-direction: column; gap: 10px; }
  .calendario__acciones { justify-items: start; }
}
`;

export default Calendario;