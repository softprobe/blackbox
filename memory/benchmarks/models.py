import os

MODEL = "gemini-2.5-flash-lite"
EMBED = "gemini-embedding-001"
REGION = "us-central1"
FLASH = "gemini-3.8-flash"
FLASH_SUITE = "oracle-flash"
S_SUITE = "longmemeval-s"


def vertex(location=REGION):
    from google import genai

    return genai.Client(
        vertexai=True, project=os.environ["GOOGLE_CLOUD_PROJECT"], location=location
    )
