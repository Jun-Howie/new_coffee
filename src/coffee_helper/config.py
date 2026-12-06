"""Project-local configuration; runtime data never belongs in the package."""
import os
from pathlib import Path

from dotenv import load_dotenv

PROJECT_ROOT = Path(__file__).resolve().parents[2]
load_dotenv(PROJECT_ROOT / '.env', override=False)
configured = Path(os.getenv('COFFEE_ROOT', str(PROJECT_ROOT))).expanduser()
ROOT = (configured if configured.is_absolute() else PROJECT_ROOT / configured).resolve()


def model_path(name, default):
    value = Path(os.getenv(name, str(default))).expanduser()
    return value if value.is_absolute() else PROJECT_ROOT / value
