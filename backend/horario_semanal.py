"""Horario semanal de actividades: un registro por semana, visible para todos y editable por ADMIN/LIDER.

Cómo usarlo:
1. Los imports ya siguen el estilo de tus otros routers (auth, gestiones, models, get_db local).
2. En main.py:  from horario_semanal import router as horario_semanal_router
                app.include_router(horario_semanal_router)
3. Crea la tabla (Base.metadata.create_all(bind=engine) o el SQL del final).
"""
from datetime import date, datetime

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import JSON, Column, Date, DateTime, Integer
from sqlalchemy.orm import Session, sessionmaker

from auth import usuario_actual_opcional
from database import engine
from gestiones import auditar
from models import Base, Usuario

router = APIRouter(prefix="/horario-semanal", tags=["horario semanal"])
SessionLocal = sessionmaker(bind=engine)


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


class HorarioSemanal(Base):
    __tablename__ = "horario_semanal"

    semana = Column(Date, primary_key=True)  # lunes de la semana
    filas = Column(JSON, nullable=False, default=dict)  # {"Nombre": {cargo, actividades, extra, horario, almuerzo}}
    actualizado_por = Column(Integer, nullable=True)
    actualizado_en = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)


class HorarioEntrada(BaseModel):
    filas: dict[str, dict]


@router.get("/{semana}")
def obtener_horario(semana: date, db: Session = Depends(get_db)):
    """Horario de la semana; si aún no existe, devuelve el de la última semana guardada (heredado=True)."""
    registro = db.get(HorarioSemanal, semana)
    if registro:
        return {"semana": semana, "filas": registro.filas, "heredado": False}

    anterior = (
        db.query(HorarioSemanal)
        .filter(HorarioSemanal.semana < semana)
        .order_by(HorarioSemanal.semana.desc())
        .first()
    )
    if anterior:
        return {"semana": semana, "filas": anterior.filas, "heredado": True}
    return {"semana": semana, "filas": {}, "heredado": False}


@router.put("/{semana}")
def guardar_horario(
    semana: date,
    datos: HorarioEntrada,
    usuario_sesion: Usuario | None = Depends(usuario_actual_opcional),
    db: Session = Depends(get_db),
):
    # El responsable se toma de la sesión, no de un parámetro que el cliente pueda inventar.
    if not usuario_sesion:
        raise HTTPException(status_code=401, detail="Inicia sesión para continuar.")
    if str(usuario_sesion.rol).upper() not in ("ADMIN", "LIDER"):
        raise HTTPException(status_code=403, detail="Solo administradores y líderes pueden editar el horario.")
    actor = db.query(Usuario).filter(Usuario.id == usuario_sesion.id).first()

    registro = db.get(HorarioSemanal, semana)
    if registro is None:
        registro = HorarioSemanal(semana=semana)
        db.add(registro)
    registro.filas = datos.filas
    registro.actualizado_por = actor.id
    auditar(db, actor, "EDITAR", "horario", None, f"Actualizó el horario semanal de actividades ({semana}).")
    db.commit()
    return {"ok": True}


# SQL equivalente si no usas create_all:
#
# CREATE TABLE IF NOT EXISTS horario_semanal (
#     semana DATE PRIMARY KEY,
#     filas JSON NOT NULL,
#     actualizado_por INTEGER,
#     actualizado_en TIMESTAMP
# );