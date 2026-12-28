@echo off
rem The hub lives on the bot PC now. This only starts the agent that lets this PC be controlled.
start "" "%~dp0agent\app\Warren.exe"
