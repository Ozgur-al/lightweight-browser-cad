from pathlib import Path
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent / '.local-ocp'))

from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.gp import gp_Pnt
from OCP.IFSelect import IFSelect_RetDone
from OCP.STEPControl import STEPControl_AsIs, STEPControl_Writer


directory = Path(sys.argv[1])
step = directory / 'assembly.step'
writer = STEPControl_Writer()
for origin, size in [((-30, -20, -20), (60, 40, 40)), ((32, -16, -14), (12, 20, 18))]:
    shape = BRepPrimAPI_MakeBox(gp_Pnt(*origin), *size).Shape()
    if writer.Transfer(shape, STEPControl_AsIs) != IFSelect_RetDone:
        raise RuntimeError('Could not transfer the smoke test box.')
if writer.Write(str(step)) != IFSelect_RetDone:
    raise RuntimeError('Could not write the smoke test STEP assembly.')

subprocess.run([sys.executable, str(Path(__file__).with_name('convert.py')), str(step), str(directory / 'assembly.glb')], check=True)
