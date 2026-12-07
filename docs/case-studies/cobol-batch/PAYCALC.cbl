       IDENTIFICATION DIVISION.
       PROGRAM-ID. PAYCALC.
       ENVIRONMENT DIVISION.
       INPUT-OUTPUT SECTION.
       FILE-CONTROL.
           SELECT EMP-FILE ASSIGN TO EMPIN.
           SELECT PAY-FILE ASSIGN TO PAYOUT.
       DATA DIVISION.
       FILE SECTION.
       FD  EMP-FILE.
           COPY EMP-REC.
       FD  PAY-FILE.
       01  PAY-RECORD.
           05  PAY-EMP-ID      PIC 9(6).
           05  PAY-NET         PIC 9(7)V99.
       WORKING-STORAGE SECTION.
       01  WS-EOF              PIC X VALUE "N".
       01  WS-TAX              PIC 9(7)V99.
       PROCEDURE DIVISION.
       MAIN-PARA.
           OPEN INPUT EMP-FILE
           OPEN OUTPUT PAY-FILE
           PERFORM UNTIL WS-EOF = "Y"
               READ EMP-FILE
                   AT END MOVE "Y" TO WS-EOF
                   NOT AT END PERFORM CALC-PARA
               END-READ
           END-PERFORM
           CLOSE EMP-FILE PAY-FILE
           STOP RUN.
       CALC-PARA.
           CALL "TAXCALC" USING EMP-SALARY WS-TAX
           MOVE EMP-ID TO PAY-EMP-ID
           COMPUTE PAY-NET = EMP-SALARY - WS-TAX
           WRITE PAY-RECORD.
