import asyncio,sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'src'))
from coffee_helper.speech import Speech
async def main():
    speech=Speech()
    try:
        await speech.warm();print('All standard reminders cached with real IndexTTS.',flush=True)
    finally:await speech.close()
asyncio.run(main())
