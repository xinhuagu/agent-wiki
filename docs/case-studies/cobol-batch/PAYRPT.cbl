       IDENTIFICATION DIVISION.
       PROGRAM-ID. PAYRPT.
       ENVIRONMENT DIVISION.
       INPUT-OUTPUT SECTION.
       FILE-CONTROL.
           SELECT EMP-FILE ASSIGN TO EMPIN.
       DATA DIVISION.
       FILE SECTION.
       FD  EMP-FILE.
           COPY EMP-REC.
       WORKING-STORAGE SECTION.
       01  WS-EOF              PIC X VALUE "N".
       01  WS-TOTAL            PIC 9(9)V99 VALUE ZEROS.
       PROCEDURE DIVISION.
       MAIN-PARA.
           OPEN INPUT EMP-FILE
           PERFORM UNTIL WS-EOF = "Y"
               READ EMP-FILE
                   AT END MOVE "Y" TO WS-EOF
                   NOT AT END ADD EMP-SALARY TO WS-TOTAL
               END-READ
           END-PERFORM
           CLOSE EMP-FILE
           DISPLAY "TOTAL " WS-TOTAL
           STOP RUN.
