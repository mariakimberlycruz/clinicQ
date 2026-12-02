# Neural voice clips — how to make them (about 10 minutes)

You need: Node 22 on your own computer, the ClinicQ server running, and an Azure Speech resource (Free F0 tier is enough). Never paste your key into chat or commit it to a file.

1. In portal.azure.com create a Speech resource, pricing tier Free F0, region Southeast Asia. Open it, "Keys and Endpoint", copy Key 1 and the region name (for example `southeastasia`).
2. Start the ClinicQ server, and set up your rooms first (the clips include the room names).
3. Open a terminal in the `tools` folder and run:

   Windows (PowerShell):
   `$env:AZURE_SPEECH_KEY="your-key"; $env:AZURE_SPEECH_REGION="southeastasia"; $env:SERVER="http://localhost:3000"; node make-voice-clips.js`

   Mac/Linux:
   `AZURE_SPEECH_KEY=your-key AZURE_SPEECH_REGION=southeastasia SERVER=http://localhost:3000 node make-voice-clips.js`

4. It prints how many clips it will make (about 90 for 4 rooms, around 220 characters, far inside the free monthly amount) and writes them to `tv/voice-clips/`. Reload the TV board. The next call should use the new voice.

Notes
- Voices default to en-PH-RosaNeural and fil-PH-BlessicaNeural. Change with EN_VOICE and FIL_VOICE after checking the current voice list in your Azure portal.
- The board plays a sentence from clips only if every piece (words, each letter and digit of the number, the room name) has a clip. Otherwise that sentence uses the browser voice, so a new room never makes the board silent. Re-run the script after adding a room or changing the announcement wording; existing clips are skipped (add `--force` to redo all).
- Tested against a fake Azure server (request format, error handling, clip playback order). Not tested with a real Azure key, so if Azure rejects a voice name the script stops with Azure's message.
- Ticket numbers in "words" style (twenty-four) still use the browser voice.
