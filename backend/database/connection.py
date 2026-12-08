import os
from pathlib import Path
from sqlalchemy import create_engine
from sqlalchemy.orm import declarative_base, sessionmaker
from dotenv import load_dotenv

BACKEND_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = BACKEND_DIR.parent
DEFAULT_DB_PATH = BACKEND_DIR / "twincity.db"
DEMO_DB_PATH = BACKEND_DIR / "demo_twincity.db"

# Load repo-root .env first, then backend/.env (without overriding explicit shell env vars)
for _env_file in (REPO_ROOT / ".env", BACKEND_DIR / ".env"):
    if _env_file.is_file():
        load_dotenv(_env_file, override=False)


def resolve_database_url(
    database_url: str | None = None,
    *,
    backend_dir: Path | None = None,
    allow_missing_default: bool = False,
) -> str:
    """Resolve DATABASE_URL, anchoring the default twincity.db to the backend package rather than CWD.

    Explicit DATABASE_URL overrides are preserved as-is. When no override is provided and the
    resolved default database does not exist, fail loudly instead of silently creating an empty DB
    unless intentional initialization is enabled (allow_missing_default or URBANOS_ALLOW_CREATE_DB=1).
    """
    explicit = database_url if database_url is not None else os.getenv("DATABASE_URL")
    if explicit:
        return explicit

    default_path = (backend_dir or BACKEND_DIR) / "twincity.db"
    allow_create = allow_missing_default or os.getenv("URBANOS_ALLOW_CREATE_DB") == "1"
    if not default_path.exists() and not allow_create:
        raise FileNotFoundError(
            f"Default UrbanOS database not found at {default_path}. "
            "For Standard/Demo Mode, run 'python seed.py --demo' and set "
            f"DATABASE_URL=sqlite:///{((backend_dir or BACKEND_DIR) / 'demo_twincity.db').as_posix()}. "
            "For Research Mode, set DATABASE_URL to an existing database copy (e.g. sqlite:////abs/path/twincity.db), "
            f"or run 'python seed.py' in {default_path.parent} to initialize an empty schema database."
        )
    return f"sqlite:///{default_path.as_posix()}"


# Check for PostgreSQL + PostGIS URL, fallback to backend-anchored SQLite DB (never CWD-relative)
DATABASE_URL = resolve_database_url()

# Use SQLite settings if it is a sqlite URL
connect_args = {}
if DATABASE_URL.startswith("sqlite"):
    connect_args = {"check_same_thread": False}

engine = create_engine(DATABASE_URL, connect_args=connect_args)
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

Base = declarative_base()


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
