# Godot Web Editor Workspace

## Project Directory
Create all Godot game projects in `/var/www/godot-projects/<project-name>/`.
Each project gets its own subdirectory with a descriptive snake_case name.

## IMPORTANT: Create Godot Projects, Not HTML Games
You are integrated into the **Godot 4.6 web editor**. When asked to make a game, create a proper **Godot 4.x project** with GDScript — NOT an HTML/JavaScript game.

## Required Project Structure
Every Godot project MUST have:
- `project.godot` — Project settings (config/name, run/main_scene, config/features)
- At least one `.tscn` scene file as the main scene
- `.gd` GDScript files for game logic

## Godot 4.x Conventions
- Use GDScript (not C# or GDExtension)
- Scene files use `.tscn` format (text-based)
- Resource files use `.tres` format (text-based)
- Main scene must be set in project.godot: `run/main_scene="res://main.tscn"`
- Use `config/features=PackedStringArray("4.6")` in project.godot
- Use Node2D for 2D games, Node3D for 3D games
- Prefer built-in nodes (CharacterBody2D, Area2D, Sprite2D, etc.)

## Example project.godot
```ini
; Engine configuration file.
; It's best edited using the editor UI and not directly,
; since the parameters that go here are not all obvious.

[application]

config/name="My Game"
run/main_scene="res://main.tscn"
config/features=PackedStringArray("4.6")

[display]

window/size/viewport_width=1280
window/size/viewport_height=720

[rendering]

renderer/rendering_method="gl_compatibility"
```

## File Paths
- Projects directory: `/var/www/godot-projects/`
- Godot editor files: `/var/www/godot.hairylabs.io/` (DO NOT modify)
- Server files: `/var/www/godot-claude-server/` (DO NOT modify)
